#!/usr/bin/env bun
/**
 * Every `tools …` command that hint text names must still exist.
 *
 * Hint text names commands through `toolCommand("macos permissions build")` or
 * `suggestCommand("tools macos", { replaceCommand: ["permissions", "build"] })`. A plain string such
 * as "Run `tools macos permissions build`" kept pointing at a command after it was renamed, and
 * nothing noticed until a user typed it. This guard parses every source file (the TypeScript syntax
 * API, with an isolated binding checker that never resolves imports) and checks each named command against the tree:
 *
 * - the first word is a tool: a `src/<tool>` entry (letter case ignored, as the macOS dispatcher
 *   does), or an alias in `TOOL_ALIASES` (`@genesiscz/utils/cli/tool-names`);
 * - each following command word is registered under that tool: `.command("<word>")`,
 *   `.alias(…)`, `.aliases([…])`, `new Command("<word>")`, `buildGroup("<word>")`, a
 *   `commandName: "<word>"` registry entry, a lazy registrar key (`clones: async () => import(…)`),
 *   an entry of a hand-routed tool's `SUBCOMMANDS` list, or a method of a method table that the tool turns
 *   into commands with `toCliCommands(api, program, { positional })` (`@genesiscz/utils/api-descriptor/cli`):
 *   each `defineMethod({ name })` that the `methods` of `api` reach in the module that declares `api`, with the
 *   methods its `positional` table gives arguments,
 *   in `src/<tool>/**` or in a module the tool imports (`@app/<other>/…`, `@genesiscz/utils/…`).
 *
 * Command words are checked per tool, not per parent command: a registrar gets its parent `Command` as a
 * parameter, often from another file, so naming that parent would need call-graph resolution. So
 * `macos calendar build` passes when both words exist anywhere under macos, and the positional-argument stop
 * below is per tool too. A renamed or removed word still fails.
 *
 * It stops at the first word that is not a command word (`--flag`, `<value>`) and after a command
 * that takes positional arguments (`.command("add <name>")`, or a chained `.argument(…)`), because
 * what follows is a value. A path built at runtime is skipped. Exit codes: 0 clean, 1 a stale
 * reference or a broken scan (a `toCliCommands` method table it cannot read is one), never anything else.
 *
 * Run: bun scripts/ci/check-tool-commands.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { TOOL_ALIASES } from "@genesiscz/utils/cli/tool-names";
import { out } from "@genesiscz/utils/logger";
import { calleeName, parseSource, stringValue, unwrap, walk } from "@genesiscz/utils/ts/source/parse";
import { resolveSpecifier } from "@genesiscz/utils/ts/source/resolve";
import ts from "typescript";
import { spawnWithDeadline } from "./spawn-deadline";

const ROOT = join(import.meta.dir, "..", "..");
const COMMAND_WORD = /^[a-z][a-z0-9-]*$/;

export interface ToolCommandRef {
    file: string;
    line: number;
    command: string;
    via: "toolCommand" | "suggestCommand";
}

export interface CommandIndex {
    hasTool(tool: string): boolean;
    alias(tool: string): readonly string[] | undefined;
    commandWords(tool: string): ReadonlySet<string>;
    /** Command words declared with positional arguments: what follows them is a value. */
    argumentCommands?(tool: string): ReadonlySet<string>;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** `const TOOL = "tools notify"` declarations of the file: name → the path after `tools `. */
function toolNameConstants(source: ts.SourceFile): Map<string, string> {
    const constants = new Map<string, string>();

    walk(source, (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
            const value = stringValue(node.initializer);

            if (value?.startsWith("tools ")) {
                constants.set(node.name.text, value.slice("tools ".length).trim());
            }
        }
    });

    return constants;
}

/** The leading string-literal words of the call's `replaceCommand: [...]` option. */
function replaceCommandWords(options: ts.Expression | undefined): string[] {
    if (!options || !ts.isObjectLiteralExpression(options)) {
        return [];
    }

    for (const property of options.properties) {
        if (
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === "replaceCommand" &&
            ts.isArrayLiteralExpression(property.initializer)
        ) {
            const words: string[] = [];

            for (const element of property.initializer.elements) {
                const value = stringValue(element);

                if (value === undefined) {
                    break;
                }

                words.push(value);
            }

            return words;
        }
    }

    return [];
}

/**
 * The whole words before a template's first value: `tools cmux rescue ${name}` reads `tools cmux rescue`,
 * and a word the value finishes (`tools notify sta${x}`) is dropped.
 */
function templateHeadWords(template: ts.TemplateExpression): string {
    const head = template.head.text;

    return /\s$/.test(head) ? head.trim() : head.replace(/\S*$/, "").trim();
}

/**
 * Every literal command path in `text`, with its 1-based line: `toolCommand("…")`, and
 * `suggestCommand("tools …")` (or a same-file `const X = "tools …"`) followed by the leading
 * string literals of its `replaceCommand`.
 */
export function findToolCommandRefs(file: string, text: string): ToolCommandRef[] {
    // Escaped identifiers still need the parser (e.g. a Unicode escape within a helper name).
    if (!text.includes("toolCommand") && !text.includes("suggestCommand") && !text.includes("\\u")) {
        return [];
    }
    const { source } = parseSource(file.endsWith(".tsx") ? file : `${file.replace(/\.tsx?$/, "")}.ts`, text);
    const constants = toolNameConstants(source);
    const refs: ToolCommandRef[] = [];

    walk(source, (node) => {
        if (!ts.isCallExpression(node)) {
            return;
        }

        const name = calleeName(node);
        const [first, options] = node.arguments;

        if (name === "toolCommand") {
            const command = stringValue(first)?.trim();

            if (command) {
                refs.push({ file, line: lineOf(source, node), command, via: "toolCommand" });
            }

            return;
        }

        if (name !== "suggestCommand" || !first) {
            return;
        }

        const target = unwrap(first);
        const literal = stringValue(first) ?? (ts.isTemplateExpression(target) ? templateHeadWords(target) : undefined);
        const base = literal?.startsWith("tools ")
            ? literal.slice("tools ".length).trim()
            : ts.isIdentifier(target)
              ? constants.get(target.text)
              : undefined;

        if (base) {
            const command = [base, ...replaceCommandWords(options)].join(" ");
            refs.push({ file, line: lineOf(source, node), command, via: "suggestCommand" });
        }
    });

    return refs.sort((a, b) => a.line - b.line);
}

export interface HardcodedCommand {
    file: string;
    line: number;
    text: string;
}

const HARDCODED = /(?:^|[^\w-])tools ([a-z][a-z0-9-]*)/g;
const HELPER_CALLS = new Set(["toolCommand", "suggestCommand", "suggestEnumFlag"]);
const TOOL_NAME_CONSTANT = /^tools [a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*$/;

/** A helper's first argument, or a part of the template that is one. */
function isHelperArgument(node: ts.Node): boolean {
    const literal = ts.isTemplateHead(node)
        ? node.parent
        : ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
          ? node.parent.parent
          : node;
    const call = literal.parent;

    return ts.isCallExpression(call) && HELPER_CALLS.has(calleeName(call) ?? "") && call.arguments[0] === literal;
}

/** The literal text a node carries: a string, a template part, or JSX text. */
function literalText(node: ts.Node): string | undefined {
    if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node) ||
        ts.isJsxText(node)
    ) {
        return node.text;
    }

    return undefined;
}

/**
 * Every string, template part or JSX text that names `tools <tool>` without going through a helper.
 * The tools-name argument of `suggestCommand`/`toolCommand`/`suggestEnumFlag`, and a
 * `const TOOL = "tools <path>"` constant that feeds one, are the helpers' own input and are skipped.
 */
export function findHardcodedToolCommands(
    file: string,
    text: string,
    isTool: (name: string) => boolean
): HardcodedCommand[] {
    // A string escape or line continuation can spell a command that is absent from the raw source.
    if (!text.includes("tools ") && !text.includes("\\")) {
        return [];
    }
    const { source } = parseSource(file.endsWith(".tsx") ? file : `${file.replace(/\.tsx?$/, "")}.ts`, text);
    const hits: HardcodedCommand[] = [];
    const sourceLines = text.split("\n");

    walk(source, (node) => {
        const value = literalText(node);

        if (value === undefined) {
            return;
        }

        const parent = node.parent;

        if (isHelperArgument(node)) {
            return;
        }

        if (ts.isVariableDeclaration(parent) && TOOL_NAME_CONSTANT.test(value)) {
            return;
        }

        if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
            return;
        }

        const line = lineOf(source, node);

        // Prose that happens to read "tools <tool>" opts out on its line, with a reason.
        if (sourceLines[line - 1]?.includes("check-tool-commands-ignore")) {
            return;
        }

        for (const match of value.matchAll(HARDCODED)) {
            if (isTool(match[1])) {
                hits.push({ file, line, text: value.trim().replace(/\s+/g, " ").slice(0, 140) });
                return;
            }
        }
    });

    return hits;
}

/** Null when `ref` names a command that exists, otherwise the error line. */
export function checkRef(ref: ToolCommandRef, index: CommandIndex): string | null {
    let words = ref.command.split(/\s+/).filter(Boolean);
    const alias = index.alias(words[0] ?? "");

    if (alias) {
        words = [...alias, ...words.slice(1)];
    }

    const [tool, ...rest] = words;
    const where = `${ref.file}:${ref.line}`;

    if (!tool || !index.hasTool(tool)) {
        return `${where} names \`tools ${ref.command}\`, but there is no src/${tool} entry or dispatcher alias "${tool}"`;
    }

    const registered = index.commandWords(tool);
    const takesArguments = index.argumentCommands?.(tool) ?? new Set<string>();

    for (const word of rest) {
        if (!COMMAND_WORD.test(word)) {
            break;
        }

        if (!registered.has(word)) {
            return `${where} names \`tools ${ref.command}\`, but no command "${word}" is registered under src/${tool}`;
        }

        if (takesArguments.has(word)) {
            break;
        }
    }

    return null;
}

interface Registrations {
    words: Set<string>;
    takesArguments: Set<string>;
}

const REGISTERING_CALLS = new Set(["command", "alias", "buildGroup"]);

/** The `.command("<word>")` a chained call such as `.argument(…)` hangs off, if any. */
function chainedCommandWords(options: {
    expression: ts.Expression;
    valuesOf: (node: ts.Expression | undefined) => string[];
}): string[] {
    let current = unwrap(options.expression);

    while (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
        if (ts.isCallExpression(current) && calleeName(current) === "command") {
            return options.valuesOf(current.arguments[0]).map((value) => value.split(/\s+/)[0]);
        }

        current = unwrap(current.expression);
    }

    return [];
}

/** Whether a lazy registrar imports a module anywhere in its body. */
function hasDynamicImport(node: ts.Node): boolean {
    let found = false;

    walk(node, (child) => {
        if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword) {
            found = true;
        }
    });

    return found;
}

/** The static identifier or string key of a command registry entry. */
function propertyKey(name: ts.PropertyName): string | undefined {
    return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/** The string literals a value can be: a literal, or both arms of a `cond ? "a" : "b"` of literals. */
function literalValues(node: ts.Expression | undefined): string[] {
    const inner = node ? unwrap(node) : undefined;
    const value = stringValue(inner);

    if (value !== undefined) {
        return [value];
    }

    if (inner && ts.isConditionalExpression(inner)) {
        const whenTrue = stringValue(unwrap(inner.whenTrue));
        const whenFalse = stringValue(unwrap(inner.whenFalse));

        if (whenTrue !== undefined && whenFalse !== undefined) {
            return [whenTrue, whenFalse];
        }
    }

    return [];
}

/** Resolve local bindings without reading imports, libraries, tsconfig, or checking diagnostics. */
function registrationValues(source: ts.SourceFile): (node: ts.Expression | undefined) => string[] {
    const host: ts.CompilerHost = {
        getSourceFile: (file) => (file === source.fileName ? source : undefined),
        getDefaultLibFileName: () => "",
        writeFile: () => {},
        getCurrentDirectory: () => "",
        getDirectories: () => [],
        fileExists: (file) => file === source.fileName,
        readFile: () => undefined,
        getCanonicalFileName: (file) => file,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
    };
    const program = ts.createProgram([source.fileName], { noLib: true, noResolve: true }, host);
    const checker = program.getTypeChecker();
    const bindings = new Map<ts.Symbol, string[]>();

    walk(source, (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
            const symbol = checker.getSymbolAtLocation(node.name);

            if (symbol) {
                const values = literalValues(node.initializer);
                const previous = bindings.get(symbol);
                bindings.set(
                    symbol,
                    previous ? (previous.length && values.length ? [...previous, ...values] : []) : values
                );
            }
        }
    });

    // Union literal writes to a binding; any dynamic or compound write invalidates inference for that binding.
    const recordWrite = (target: ts.Expression, values: string[]): void => {
        const inner = unwrap(target);

        if (ts.isIdentifier(inner)) {
            const symbol = ts.isShorthandPropertyAssignment(inner.parent)
                ? checker.getShorthandAssignmentValueSymbol(inner.parent)
                : checker.getSymbolAtLocation(inner);
            const previous = symbol && bindings.get(symbol);

            if (symbol && previous) {
                bindings.set(symbol, previous.length && values.length ? [...previous, ...values] : []);
            }
        } else if (ts.isArrayLiteralExpression(inner)) {
            for (const element of inner.elements) {
                recordWrite(element, []);
            }
        } else if (ts.isObjectLiteralExpression(inner)) {
            for (const property of inner.properties) {
                if (ts.isShorthandPropertyAssignment(property)) {
                    recordWrite(property.name, []);
                } else if (ts.isPropertyAssignment(property)) {
                    recordWrite(property.initializer, []);
                } else if (ts.isSpreadAssignment(property)) {
                    recordWrite(property.expression, []);
                }
            }
        } else if (ts.isSpreadElement(inner)) {
            recordWrite(inner.expression, []);
        } else if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            recordWrite(inner.left, []);
        }
    };

    walk(source, (node) => {
        if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
            recordWrite(
                node.left,
                node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? literalValues(node.right) : []
            );
        } else if (
            (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
            (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
        ) {
            recordWrite(node.operand, []);
        } else if (
            (ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
            !ts.isVariableDeclarationList(node.initializer)
        ) {
            recordWrite(node.initializer, []);
        }
    });

    return (node) => {
        const inner = node && unwrap(node);

        if (inner && ts.isIdentifier(inner)) {
            const symbol = checker.getSymbolAtLocation(inner);

            return (symbol && bindings.get(symbol)) ?? [];
        }

        return literalValues(node);
    };
}

/** An identifier and the module that declares it: the specifier it is imported from, or none when the file declares it. */
interface BindingRef {
    name: string;
    specifier?: string;
}

/** A `toCliCommands(api, program, { positional })` call, which registers one command per method of `api`. */
interface MethodTableRef {
    /** The calling file: a relative specifier and a local binding resolve from it. */
    from: string;
    api: BindingRef;
    /** The table of the methods that take arguments, when it is a binding rather than an object literal. */
    positional?: BindingRef;
}

interface ScannedFile {
    /** The modules the file imports, static and dynamic. */
    modules: string[];
    tables: MethodTableRef[];
}

/** The local names an import declaration binds, each with the name it has in the imported module. */
function importedBindings(declaration: ts.ImportDeclaration, specifier: string): [string, BindingRef][] {
    const named = declaration.importClause?.namedBindings;

    if (!named || !ts.isNamedImports(named)) {
        return [];
    }

    return named.elements.map((element) => [
        element.name.text,
        { name: (element.propertyName ?? element.name).text, specifier },
    ]);
}

/** The value of `key` in an object literal: `key: value`, or the identifier of a `{ key }` shorthand. */
function propertyValue(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
    for (const property of object.properties) {
        if (ts.isPropertyAssignment(property) && propertyKey(property.name) === key) {
            return unwrap(property.initializer);
        }

        if (ts.isShorthandPropertyAssignment(property) && property.name.text === key) {
            return property.name;
        }
    }

    return undefined;
}

/** The methods of a positional table (`{ show: ["ref"] }`) that take at least one argument. */
function positionalMethods(table: ts.Expression): string[] {
    const inner = unwrap(table);

    if (!ts.isObjectLiteralExpression(inner)) {
        return [];
    }

    return inner.properties.flatMap((property) => {
        if (!ts.isPropertyAssignment(property)) {
            return [];
        }

        const key = propertyKey(property.name);
        const value = unwrap(property.initializer);

        return key && ts.isArrayLiteralExpression(value) && value.elements.length > 0 ? [key] : [];
    });
}

/**
 * The names of the `defineMethod({ name })` calls that the `methods` of an API descriptor reach, following the
 * module's own top-level bindings (`methods: Object.values(workMethods)` reads `workMethods`).
 */
function methodNames(api: ts.Expression, values: ReadonlyMap<string, ts.Expression>): string[] {
    const inner = unwrap(api);
    const descriptor = ts.isCallExpression(inner) && inner.arguments[0] ? unwrap(inner.arguments[0]) : inner;
    const methods = ts.isObjectLiteralExpression(descriptor) ? propertyValue(descriptor, "methods") : undefined;
    const names: string[] = [];
    const followed = new Set<string>();
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && calleeName(node) === "defineMethod") {
            const method = node.arguments[0] && unwrap(node.arguments[0]);
            const name =
                method && ts.isObjectLiteralExpression(method) ? stringValue(propertyValue(method, "name")) : undefined;

            if (name) {
                names.push(name);
            }

            return;
        }

        const memberName = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;

        if (ts.isIdentifier(node) && !memberName) {
            const value = values.get(node.text);

            if (value && !followed.has(node.text)) {
                followed.add(node.text);
                visit(value);
            }

            return;
        }

        ts.forEachChild(node, visit);
    };

    if (methods) {
        visit(methods);
    }

    return names;
}

/** The top-level `const` and `let` values of a module, by name. */
function moduleValues(file: string): Map<string, ts.Expression> {
    const { source } = parseSource(file, readFileSync(file, "utf8"));
    const values = new Map<string, ts.Expression>();

    for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue;
        }

        for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.initializer) {
                values.set(declaration.name.text, declaration.initializer);
            }
        }
    }

    return values;
}

/** A specifier as a file under `src`: `@genesiscz/utils/…`, `@app/…`, or a path relative to `from`. */
function moduleFile({ src, from, specifier }: { src: string; from: string; specifier: string }): string | undefined {
    const utils = /^@genesiscz\/utils\/(.+)$/.exec(specifier)?.[1];

    if (utils) {
        return utilsModuleFile(src, utils);
    }

    const app = /^@app\/(.+)$/.exec(specifier)?.[1];
    const resolved = app
        ? resolveSpecifier({ specifier: join(src, app), exists: existsSync })
        : specifier.startsWith(".")
          ? resolveSpecifier({ from, specifier, exists: existsSync })
          : null;

    return resolved ?? undefined;
}

/**
 * The command words of one `toCliCommands` call: the name of each method of its table, and the methods its positional
 * table gives arguments. A table the scan cannot read throws: every verb of the tool would read as stale otherwise.
 */
function methodTableCommands({
    root,
    src,
    table,
}: {
    root: string;
    src: string;
    table: MethodTableRef;
}): Registrations {
    const caller = relative(root, table.from);
    const readBinding = (binding: BindingRef): { value: ts.Expression; values: Map<string, ts.Expression> } => {
        const file =
            binding.specifier === undefined
                ? table.from
                : moduleFile({ src, from: table.from, specifier: binding.specifier });
        const values = file ? moduleValues(file) : new Map<string, ts.Expression>();
        const value = values.get(binding.name);

        if (!value) {
            throw new Error(
                `${caller} passes ${binding.name} to toCliCommands, but ${binding.specifier ?? caller} declares no top-level ${binding.name} to read its commands from`
            );
        }

        return { value, values };
    };

    const api = readBinding(table.api);
    const names = methodNames(api.value, api.values);

    if (names.length === 0) {
        throw new Error(
            `${caller} passes ${table.api.name} to toCliCommands, but its methods reach no defineMethod({ name: "…" }) the scan can read`
        );
    }

    const takesArguments = table.positional ? positionalMethods(readBinding(table.positional).value) : [];

    return {
        words: new Set(names.filter((name) => COMMAND_WORD.test(name))),
        takesArguments: new Set(takesArguments.filter((name) => COMMAND_WORD.test(name))),
    };
}

/** Records the command words a source file registers; returns the modules it imports and the method tables it turns into commands. */
function scanSourceFile(path: string, into: Registrations): ScannedFile {
    const { source } = parseSource(path, readFileSync(path, "utf8"));
    const modules: string[] = [];
    const imported = new Map<string, BindingRef>();
    const tableCalls: { api: string; positional?: string }[] = [];
    let resolveBinding: ReturnType<typeof registrationValues> | undefined;
    const valuesOf = (node: ts.Expression | undefined): string[] => {
        if (node && ts.isIdentifier(unwrap(node))) {
            resolveBinding ??= registrationValues(source);
            return resolveBinding(node);
        }

        return literalValues(node);
    };

    const add = (declared: string | undefined): void => {
        const word = declared?.split(/\s+/)[0];

        if (word && COMMAND_WORD.test(word)) {
            into.words.add(word);

            if (declared && /[<[]/.test(declared)) {
                into.takesArguments.add(word);
            }
        }
    };

    // `toCliCommands(api, program, { positional })` registers one command per method of `api`, read once the tool's
    // files are known. A test's table is not the tool's CLI.
    const recordMethodTable = (call: ts.CallExpression): void => {
        const api = call.arguments[0] && unwrap(call.arguments[0]);
        const options = call.arguments[2] && unwrap(call.arguments[2]);

        if (!api || !ts.isIdentifier(api) || /\.test\.tsx?$/.test(path)) {
            return;
        }

        const positional =
            options && ts.isObjectLiteralExpression(options) ? propertyValue(options, "positional") : undefined;
        const positionalName = positional && ts.isIdentifier(positional) ? positional.text : undefined;

        for (const method of positional && !positionalName ? positionalMethods(positional) : []) {
            if (COMMAND_WORD.test(method)) {
                into.takesArguments.add(method);
            }
        }

        tableCalls.push({ api: api.text, positional: positionalName });
    };

    walk(source, (node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            const specifier = stringValue(node.moduleSpecifier);

            if (specifier) {
                modules.push(specifier);

                for (const [local, binding] of ts.isImportDeclaration(node) ? importedBindings(node, specifier) : []) {
                    imported.set(local, binding);
                }
            }

            return;
        }

        if (ts.isCallExpression(node)) {
            if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                const specifier = stringValue(node.arguments[0]);

                if (specifier) {
                    modules.push(specifier);
                }

                return;
            }

            const name = calleeName(node);
            const [first] = node.arguments;

            if (name && REGISTERING_CALLS.has(name)) {
                for (const value of valuesOf(first)) {
                    add(value);
                }
            } else if (name === "toCliCommands") {
                recordMethodTable(node);
            } else if (name === "aliases" && first && ts.isArrayLiteralExpression(first)) {
                for (const element of first.elements) {
                    add(stringValue(element));
                }
            } else if (
                (name === "argument" || name === "arguments") &&
                ts.isPropertyAccessExpression(node.expression)
            ) {
                for (const word of chainedCommandWords({ expression: node.expression.expression, valuesOf })) {
                    if (COMMAND_WORD.test(word)) {
                        into.takesArguments.add(word);
                    }
                }
            }

            return;
        }

        if (ts.isNewExpression(node) && calleeName(node) === "Command") {
            add(stringValue(node.arguments?.[0]));
            return;
        }

        // A tool with no commander program routes argv by hand against a `SUBCOMMANDS` list (`tools cc`).
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /(^|_)SUBCOMMANDS$/.test(node.name.text)) {
            const value = node.initializer && unwrap(node.initializer);
            const list = value && ts.isNewExpression(value) ? value.arguments?.[0] : value;

            if (list && ts.isArrayLiteralExpression(list)) {
                for (const element of list.elements) {
                    add(stringValue(element));
                }
            }

            return;
        }

        if (ts.isPropertyAssignment(node)) {
            const key = propertyKey(node.name);

            if (key === "commandName") {
                add(stringValue(node.initializer));
            } else if (
                key &&
                ts.isArrowFunction(node.initializer) &&
                node.initializer.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
                hasDynamicImport(node.initializer)
            ) {
                add(key);
            }
        }
    });

    const binding = (name: string): BindingRef => imported.get(name) ?? { name };

    return {
        modules,
        tables: tableCalls.map((call) => ({
            from: path,
            api: binding(call.api),
            positional: call.positional === undefined ? undefined : binding(call.positional),
        })),
    };
}

function sourceFiles(dir: string): string[] {
    if (!existsSync(dir)) {
        return [];
    }

    const files: string[] = [];

    for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry.startsWith(".")) {
            continue;
        }

        const path = join(dir, entry);

        if (statSync(path).isDirectory()) {
            files.push(...sourceFiles(path));
        } else if (/\.(ts|tsx)$/.test(entry)) {
            files.push(path);
        }
    }

    return files;
}

/** `src/utils/<path>` as a file: `<path>.ts`, `<path>.tsx` or its `index`. */
function utilsModuleFile(src: string, path: string): string | undefined {
    const base = join(src, "utils", path);

    return [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find((file) =>
        existsSync(file)
    );
}

/** The tools, dispatcher aliases and registered command words of the tree at `root`. */
export function buildCommandIndex(root: string): CommandIndex {
    const src = join(root, "src");
    // Lowercased name → folder: the dispatcher finds `src/Internal` for `tools internal`, because
    // the macOS file system ignores letter case.
    const tools = new Map<string, string>();

    for (const entry of existsSync(src) ? readdirSync(src) : []) {
        const path = join(src, entry);

        if (statSync(path).isDirectory()) {
            if (existsSync(join(path, "index.ts")) || existsSync(join(path, "index.tsx"))) {
                tools.set(entry.toLowerCase(), entry);
            }
        } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
            const name = entry.replace(/\.tsx?$/, "");
            tools.set(name.toLowerCase(), name);
        }
    }

    const aliases = TOOL_ALIASES;
    const byTool = new Map<string, Registrations>();
    const byFile = new Map<string, Registrations & ScannedFile>();
    const collect = (file: string, into: Registrations & { tables: MethodTableRef[] }): string[] => {
        let entry = byFile.get(file);
        if (!entry) {
            const registered: Registrations = { words: new Set(), takesArguments: new Set() };
            entry = { ...registered, ...scanSourceFile(file, registered) };
            byFile.set(file, entry);
        }
        for (const word of entry.words) {
            into.words.add(word);
        }
        for (const word of entry.takesArguments) {
            into.takesArguments.add(word);
        }
        into.tables.push(...entry.tables);
        return entry.modules;
    };

    const registrations = (tool: string): Registrations => {
        const cached = byTool.get(tool);

        if (cached) {
            return cached;
        }

        const folder = tools.get(tool.toLowerCase()) ?? tool;
        const tables: MethodTableRef[] = [];
        const found = { words: new Set<string>(), takesArguments: new Set<string>(), tables };
        const extraFiles = new Set<string>();
        const utilsFiles = new Set<string>();

        for (const file of sourceFiles(join(src, folder))) {
            for (const specifier of collect(file, found)) {
                const app = /^@app\/([^/]+)\//.exec(specifier)?.[1];

                if (app && app !== folder) {
                    for (const other of sourceFiles(join(src, app))) {
                        extraFiles.add(other);
                    }
                }

                const utils = /^@genesiscz\/utils\/(.+)$/.exec(specifier)?.[1];
                const module = utils ? utilsModuleFile(src, utils) : undefined;

                if (module) {
                    utilsFiles.add(module);
                }
            }
        }

        for (const file of extraFiles) {
            collect(file, found);
        }

        // A utils module is often a barrel (`index.ts` re-exporting `./commander`): follow its
        // relative imports and re-exports one hop, where the registrations live.
        for (const file of utilsFiles) {
            for (const specifier of collect(file, found)) {
                const resolved = specifier.startsWith(".")
                    ? resolveSpecifier({ from: file, specifier, exists: existsSync })
                    : null;

                if (resolved && !utilsFiles.has(resolved)) {
                    collect(resolved, found);
                }
            }
        }

        // A tool that makes its commands from a method table (`tools work`) registers no `.command("<verb>")` to read.
        for (const table of found.tables) {
            const derived = methodTableCommands({ root, src, table });

            for (const word of derived.words) {
                found.words.add(word);
            }

            for (const word of derived.takesArguments) {
                found.takesArguments.add(word);
            }
        }

        byTool.set(tool, found);
        return found;
    };

    return {
        hasTool: (tool) => tools.has(tool.toLowerCase()) || aliases.has(tool),
        alias: (tool) => aliases.get(tool),
        commandWords: (tool) => registrations(tool).words,
        argumentCommands: (tool) => registrations(tool).takesArguments,
    };
}

/** Every stale reference in `files` (paths relative to `root`). */
export function checkTree(root: string, files: string[]): string[] {
    const index = buildCommandIndex(root);
    const errors: string[] = [];

    for (const file of files) {
        for (const ref of findToolCommandRefs(file, readFileSync(join(root, file), "utf8"))) {
            const error = checkRef(ref, index);

            if (error) {
                errors.push(error);
            }
        }
    }

    return errors;
}

function trackedSourceFiles(root: string): string[] {
    const result = spawnWithDeadline(["git", "ls-files", "src/**/*.ts", "src/**/*.tsx"], { cwd: root });

    if (result.exitCode !== 0) {
        throw new Error(`git ls-files failed (exit ${result.exitCode}): ${result.stderr.toString().trim()}`);
    }

    return result.stdout
        .toString()
        .split("\n")
        .filter((path) => path && !/\.test\.tsx?$/.test(path));
}

/**
 * Files whose `tools …` text is data or ships outside this checkout, so a helper call is wrong there:
 * test fixture data (`*.data.ts`), the jev grep evaluation questions, and the artifact starters, which
 * are copied into a user's folder where no repository module resolves.
 */
const HARDCODED_SCAN_EXEMPT = [
    /\.data\.tsx?$/,
    /^src\/jev\/lib\/grep\/evaluations\//,
    /^src\/artifact\/runtime\/starters\//,
];

export function exemptFromHardcodedScan(path: string): boolean {
    return HARDCODED_SCAN_EXEMPT.some((pattern) => pattern.test(path));
}

/** `--list-hardcoded [paths…]` prints the work list; `--strict` also fails on any hardcoded command. */
function hardcodedIn(root: string, files: string[]): HardcodedCommand[] {
    const index = buildCommandIndex(root);

    return files
        .filter((file) => !exemptFromHardcodedScan(file))
        .flatMap((file) =>
            findHardcodedToolCommands(file, readFileSync(join(root, file), "utf8"), (name) => index.hasTool(name))
        );
}

if (import.meta.main) {
    try {
        const argv = process.argv.slice(2);
        const files = trackedSourceFiles(ROOT);

        if (argv[0] === "--list-hardcoded") {
            const prefixes = argv.slice(1);
            const scoped =
                prefixes.length > 0 ? files.filter((file) => prefixes.some((p) => file.startsWith(p))) : files;
            const hits = hardcodedIn(ROOT, scoped);

            for (const hit of hits) {
                out.println(`${hit.file}:${hit.line}  ${hit.text}`);
            }

            out.println(
                `check-tool-commands: ${hits.length} hardcoded command(s) in ${new Set(hits.map((hit) => hit.file)).size} file(s)`
            );
            process.exit(0);
        }

        const errors = checkTree(ROOT, files);

        for (const error of errors) {
            out.println(`× ${error}`);
        }

        const hardcoded = argv.includes("--strict") ? hardcodedIn(ROOT, files) : [];

        for (const hit of hardcoded) {
            out.println(
                `× ${hit.file}:${hit.line} names a command in a plain string; use toolCommand(…) or suggestCommand(…): ${hit.text}`
            );
        }

        if (errors.length > 0 || hardcoded.length > 0) {
            out.println(
                `check-tool-commands: ${errors.length} stale command reference(s), ${hardcoded.length} hardcoded command(s)`
            );
            process.exit(1);
        }

        out.println(`check-tool-commands: OK (${files.length} source files)`);
    } catch (error) {
        out.println(`check-tool-commands: scan failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}
