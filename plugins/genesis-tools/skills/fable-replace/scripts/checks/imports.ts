/**
 * Imports by themselves. For a TypeScript or JavaScript file of the run: a name that the added text uses and nothing
 * binds gets its import line, and an import binding that this run made unused goes away. The answer of "where from" is
 * what the repository already does; when it does two things, the caller gets a warning and no import.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import type * as TS from "typescript";
import { dominantEol, identifierPattern } from "../internal";
import { lineOf, toPosix } from "../move-imports-shared";
import {
    createResolver,
    fileStyle,
    type ImportStatement,
    maskNonCode,
    mergeNamed,
    type NamedSpecifier,
    parseImports,
    placement,
    type Resolver,
    renderStatement,
    runsAtLoadText,
    selectTsReader,
    type TsReader,
    textReader,
} from "../move-imports-ts";
import type { ImportRequest } from "../types";
import type { CheckInput, CheckNote, PlannedFile, PrewriteResult } from "./types";

const CODE_FILE = /\.(?:[mc]?ts|tsx|jsx?|mjs)$/i;
const DECLARATION_FILE = /\.d(?:\.[\w-]+)?\.[mc]?ts$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.[mc]?[jt]sx?$|[\\/]__tests__[\\/])/;
const SEARCHED = [
    ...["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map((extension) => `*.${extension}`),
    ":(exclude,glob)**/node_modules/**",
];
const MAX_NEIGHBOURS = 40;
const SEARCH_TIMEOUT_MS = 10_000;
const NOT_NAMES = new Set(
    "arguments async await const default false globalThis null super this true undefined".split(" ")
);
/** Globals that neither the runtime nor a lib file declares at the top level. */
const MODULE_GLOBALS = new Set(["__dirname", "__filename", "require", "module", "exports", "NodeJS", "JSX"]);

type BindingKind = "named" | "default" | "namespace";

/** One place the repository takes a name from. */
interface Source {
    /** Equal for two spellings of one module. */
    module: string;
    kind: BindingKind;
    /** The module's file, when the specifier resolves to one. */
    abs: string | null;
    specifier: string;
    typeOnly: boolean;
}

interface Missing {
    name: string;
    /** The first added line that uses it, in the content the ops leave. */
    line: number;
    typeOnly: boolean;
    /** Set when this run removed the import that bound the name: it says where the name comes from. */
    removed?: RemovedImport;
}

interface RemovedImport {
    specifier: string;
    kind: BindingKind;
    /** The name the module exports it under; `default` for a default binding. */
    imported: string;
    attributes?: string;
}

interface Analysis {
    file: PlannedFile;
    statements: ImportStatement[];
    missing: Missing[];
    /** Local names of imports that this run left without a use. */
    unused: Set<string>;
    /** Local names that are imported as a type and that this run started to use as a value. */
    upgraded: Set<string>;
}

interface Addition {
    name: string;
    /** The exported name, when the local one is an alias of it. */
    imported?: string;
    kind: BindingKind;
    module: string;
    specifier: string;
    typeOnly: boolean;
}

/** One change of the text; `notes` are reported at the line the change lands on. */
interface Edit {
    start: number;
    end: number;
    text: string;
    notes: string[];
}

interface Tools {
    reader: TsReader;
    resolver: Resolver;
    /** The content each file of the run will have; it wins over the disk. */
    planned: Map<string, string>;
    warnings: CheckNote[];
}

const readSource = (tools: Tools, abs: string): string | null => {
    const planned = tools.planned.get(abs);
    if (planned !== undefined) {
        return planned;
    }

    try {
        return readFileSync(abs, "utf8");
    } catch {
        // git lists a deleted file until it is staged: it has nothing to say about a name.
        return null;
    }
};

const loaderOf = (file: string): "ts" | "tsx" | "jsx" => {
    if (/\.tsx$/i.test(file)) {
        return "tsx";
    }

    if (/\.[mc]?ts$/i.test(file)) {
        return "ts";
    }

    // A .js file can hold JSX.
    return "jsx";
};

/** Why the text does not parse, in the parser's first line; null when it does. */
const parseProblem = (file: string, text: string): string | null => {
    try {
        new Bun.Transpiler({ loader: loaderOf(file) }).scan(text.replace(/^\uFEFF/, ""));
        return null;
    } catch (error) {
        return (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160);
    }
};

/** The lines of `after` that `before` does not have as often, with their 1-based line numbers. */
const addedLines = (before: string, after: string): { line: number; text: string }[] => {
    const left = new Map<string, number>();
    for (const text of before.split(/\r?\n/)) {
        left.set(text, (left.get(text) ?? 0) + 1);
    }

    return after.split(/\r?\n/).flatMap((text, index) => {
        const count = left.get(text) ?? 0;
        if (count > 0) {
            left.set(text, count - 1);
            return [];
        }

        return [{ line: index + 1, text }];
    });
};

const boundNames = (tools: Tools, text: string, file: string): { all: Set<string>; imported: Set<string> } => {
    const imported = new Set<string>();
    for (const statement of tools.reader.imports(text, file)) {
        if (statement.keyword !== "import") {
            continue;
        }

        for (const name of [statement.defaultName, statement.namespace]) {
            if (name !== undefined) {
                imported.add(name);
            }
        }

        for (const entry of statement.named ?? []) {
            imported.add(entry.local);
        }
    }

    const equals = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?import[ \t]+(?:type[ \t]+)?([\w$]+)[ \t]*=/gm)];
    return {
        imported,
        all: new Set([
            ...imported,
            ...equals.map((match) => match[1]),
            ...tools.reader.declarations(text, file).names.keys(),
        ]),
    };
};

let libraryNames: Set<string> | null | undefined;

const readLibraryGlobals = (): Set<string> | null => {
    const locatorFile = join(import.meta.dir, "..", "..", "..", "..", "lib", "locate-genesis-tools.ts");
    if (!existsSync(locatorFile)) {
        return null;
    }

    const locator = createRequire(import.meta.url)(
        locatorFile
    ) as typeof import("../../../../lib/locate-genesis-tools.ts");
    const install = locator.locateGenesisTools();
    if (install === null) {
        return null;
    }

    // The package can be a shim whose lib files live elsewhere, so the compiler says where they are.
    const compiler = locator.requireTypeScript(install) as typeof TS;
    const lib = dirname(compiler.getDefaultLibFilePath({}));
    const names = new Set<string>();
    for (const name of existsSync(lib) ? readdirSync(lib) : []) {
        if (!/^lib\..*\.d\.ts$/.test(name)) {
            continue;
        }

        const declared = /^(?:declare )?(?:var|let|const|function|class|interface|type|namespace|enum) ([\w$]+)/gm;
        for (const match of readFileSync(join(lib, name), "utf8").matchAll(declared)) {
            names.add(match[1]);
        }
    }

    return names.size === 0 ? null : names;
};

/** Every name the compiler's own lib files declare globally (`Record`, `HTMLElement`, `open`); null when unread. */
const libraryGlobals = (): Set<string> | null => {
    if (libraryNames === undefined) {
        libraryNames = readLibraryGlobals();
    }

    return libraryNames;
};

const isGlobal = (name: string): boolean =>
    MODULE_GLOBALS.has(name) || name in globalThis || libraryGlobals()?.has(name) === true;

/**
 * Whether `name` is used as a value. The reader hides a type reference behind a local `type` of the same name and
 * keeps a value reference free, so a wrapper with that one declaration answers it.
 */
const usedAsValue = (tools: Tools, text: string, file: string, name: string): boolean => {
    let body = text.replace(/^\uFEFF/, "");
    for (const statement of tools.reader.imports(body, file).reverse()) {
        const blank = body.slice(statement.start, statement.end).replace(/[^\n]/g, " ");
        body = `${body.slice(0, statement.start)}${blank}${body.slice(statement.end)}`;
    }

    return tools.reader.uses(`namespace __fableReplace {\ntype ${name} = 0;\n${body}\n}`, file)(name);
};

/** The first line that uses `name` outside its comments and imports, 1-based. */
const lineUsing = (text: string, name: string): number => {
    const word = new RegExp(identifierPattern(name), "u");
    const lines = text.split(/\r?\n/);
    return lines.findIndex((line) => !/^\s*(\/\/|\/?\*|import\b)/.test(line) && word.test(line)) + 1 || 1;
};

/** Where each import binding of `text` comes from, by its local name. */
const bindingsOf = (tools: Tools, text: string, file: string): Map<string, RemovedImport> => {
    const found = new Map<string, RemovedImport>();
    for (const { keyword, specifier, attributes, defaultName, namespace, named } of tools.reader.imports(text, file)) {
        if (keyword !== "import") {
            continue;
        }

        const from = { specifier, attributes };
        if (defaultName !== undefined) {
            found.set(defaultName, { ...from, kind: "default", imported: "default" });
        }

        if (namespace !== undefined) {
            found.set(namespace, { ...from, kind: "namespace", imported: namespace });
        }

        for (const { local, imported } of named ?? []) {
            found.set(local, { ...from, kind: imported === "default" ? "default" : "named", imported });
        }
    }

    return found;
};

const analyse = (tools: Tools, file: PlannedFile): Analysis | null => {
    const { after, abs } = file;
    const before = file.before ?? "";
    const problem = parseProblem(abs, after);
    if (problem !== null) {
        tools.warnings.push({
            file: file.file,
            text: `imports not checked: the new content does not parse: ${problem}`,
        });
        return null;
    }

    const statements = tools.reader.imports(after, abs);
    const usesAfter = tools.reader.uses(after, abs);
    const usesBefore = tools.reader.uses(before, abs);
    const boundAfter = boundNames(tools, after, abs);
    const boundBefore = boundNames(tools, before, abs);
    const jsx = /\.[jt]sx$/i.test(abs);

    // A CommonJS script takes no `import` line.
    const commonJs =
        /\.jsx?$/i.test(abs) && statements.length === 0 && /\brequire\s*\(|\bmodule\.exports\b/.test(after);
    const oldParses = file.before !== null && parseProblem(abs, before) === null;
    const missing = new Map<string, Missing>();
    const isTypeOnly = (name: string): boolean =>
        /\.(?:[mc]?ts|tsx)$/i.test(abs) && !usedAsValue(tools, after, abs, name);
    for (const added of commonJs ? [] : addedLines(before, after)) {
        for (const [name] of added.text.matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu)) {
            if (missing.has(name) || NOT_NAMES.has(name) || boundAfter.all.has(name) || !usesAfter(name)) {
                continue;
            }

            // Free and unbound before as well: it was not this run that brought it, and it can be an ambient name.
            if ((usesBefore(name) && !boundBefore.all.has(name)) || isGlobal(name)) {
                continue;
            }

            // The reader's scope of `infer X` is the node alone, so the branch that uses it looks free.
            if (new RegExp(`\\binfer\\s+${identifierPattern(name)}`).test(after)) {
                continue;
            }

            missing.set(name, { name, line: added.line, typeOnly: isTypeOnly(name) });
        }
    }

    // A name whose import this run removed while the file still uses it: no added line has to name it.
    for (const name of commonJs || !oldParses ? [] : boundBefore.imported) {
        if (!missing.has(name) && !boundAfter.all.has(name) && usesAfter(name) && !isGlobal(name)) {
            missing.set(name, { name, line: lineUsing(after, name), typeOnly: isTypeOnly(name) });
        }
    }

    const importedBefore = oldParses ? bindingsOf(tools, before, abs) : new Map<string, RemovedImport>();
    for (const wanted of missing.values()) {
        wanted.removed = importedBefore.get(wanted.name);
    }

    const unused = new Set<string>();
    const upgraded = new Set<string>();
    if (file.before !== null && !oldParses && statements.length > 0) {
        tools.warnings.push({
            file: file.file,
            text: "unused imports not checked: the old content does not parse",
        });
    }

    if (oldParses) {
        for (const statement of statements) {
            if (statement.keyword !== "import") {
                continue;
            }

            const typedNames = (statement.named ?? [])
                .filter((entry) => statement.typeOnly || /^type\s/.test(entry.raw))
                .map((entry) => entry.local);
            if (statement.typeOnly) {
                typedNames.push(...[statement.defaultName, statement.namespace].flatMap((name) => name ?? []));
            }

            for (const name of typedNames) {
                if (usedAsValue(tools, after, abs, name) && !usedAsValue(tools, before, abs, name)) {
                    upgraded.add(name);
                }
            }

            const locals = [
                ...(statement.named ?? []).map((entry) => entry.local),
                ...[statement.defaultName, statement.namespace].flatMap((name) => name ?? []),
            ];
            for (const name of locals) {
                const factory = jsx && (name === "React" || name === "h") && /<[A-Za-z>]/.test(after);
                const documented = new RegExp(
                    `(?:\\{@(?:link|see)|@(?:type|param|returns?|typedef|satisfies)\\s*\\{)[^}]*${identifierPattern(name)}`
                ).test(after);
                if (boundBefore.imported.has(name) && usesBefore(name) && !usesAfter(name) && !factory && !documented) {
                    unused.add(name);
                }
            }
        }
    }

    return { file, statements, missing: [...missing.values()], unused, upgraded };
};

/** The folder with the `.git` entry above `dir`, or null outside a repository. */
const repositoryOf = (dir: string): string | null => {
    for (let at = dir; ; at = dirname(at)) {
        if (existsSync(join(at, ".git"))) {
            return at;
        }

        if (dirname(at) === at) {
            return null;
        }
    }
};

/** Without a repository to search: the files of the folder, and `near`, the modules the asking files import. */
const neighbours = (tools: Tools, dir: string, near: string[] = []): string[] => {
    const onDisk = existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
    const planned = [...tools.planned.keys()].filter((abs) => dirname(abs) === dir);
    return [...new Set([...onDisk, ...planned, ...near])].filter((abs) => CODE_FILE.test(abs));
};

/** What is searched without the repository: the folder, the files of this run and `near`. */
const closeBy = (tools: Tools, dir: string, near: string[]): string[] => [
    ...new Set([...neighbours(tools, dir, near), ...[...tools.planned.keys()].filter((abs) => CODE_FILE.test(abs))]),
];

/** Whether a module file still gives `name`. True where that cannot be told: a package, a CommonJS file. */
const exportsName = (tools: Tools, abs: string, name: string, seen = new Set<string>()): boolean => {
    if (!CODE_FILE.test(abs) || DECLARATION_FILE.test(abs) || abs.includes(`${sep}node_modules${sep}`)) {
        return true;
    }

    const text = seen.has(abs) ? null : readSource(tools, abs);
    seen.add(abs);
    if (text === null) {
        return false;
    }

    const masked = maskNonCode(text);
    if (parseProblem(abs, text) !== null || /\bmodule\.exports\b|\bexports\.|\bexport\s*=/.test(masked)) {
        return true;
    }

    // `export { a, b as c }`, with or without `from`, types too.
    const listed = [...masked.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)].flatMap(([, list]) =>
        list.split(",").map((entry) => entry.trim().split(/\s+/))
    );
    // `export default interface X` has no value and no name of its own for the two readers below.
    if (listed.some((words) => words.at(-1) === name) || (name === "default" && /\bexport\s+default\b/.test(masked))) {
        return true;
    }

    const word = identifierPattern(name);
    // `export default function a` gives the name `default` and no `a`.
    const onlyDefault = new RegExp(
        `\\bexport\\s+default\\s+(?:async\\s+)?(?:abstract\\s+)?(?:function\\b\\s*\\*?|class\\b|interface\\b)\\s*${word}`,
        "u"
    ).test(masked);
    const renamed = listed.some((words) => words.at(-3) === name && words.at(-2) === "as");
    if (
        new Bun.Transpiler({ loader: loaderOf(abs) }).scan(text.replace(/^\uFEFF/, "")).exports.includes(name) ||
        (!renamed && !onlyDefault && tools.reader.declarations(text, abs).names.get(name)?.exported === true) ||
        new RegExp(`\\bexport\\s*\\*\\s*as\\s+${word}`, "u").test(masked)
    ) {
        return true;
    }

    // `export *` passes every name on, the default one never.
    return (
        name !== "default" &&
        tools.reader.imports(text, abs).some((statement) => {
            if (statement.keyword !== "export" || !statement.star || statement.namespace !== undefined) {
                return false;
            }

            const next = moduleOf(tools, abs, statement.specifier);
            return next !== null && (next.abs === null || exportsName(tools, next.abs, name, seen));
        })
    );
};

/** The files that can know one of `names`; `failed` says why the repository itself could not be searched. */
const searchFiles = (
    tools: Tools,
    {
        root,
        dir,
        asked,
        names,
        near,
        timeoutMs,
    }: { root: string | null; dir: string; asked: string; names: string[]; near: string[]; timeoutMs: number }
): { files: string[]; failed?: string } => {
    if (root === null) {
        return { files: closeBy(tools, dir, near) };
    }

    const result = spawnSync(
        "git",
        [
            "grep",
            "-l",
            "-z",
            "-I",
            "-w",
            "-F",
            "--untracked",
            ...names.flatMap((name) => ["-e", name]),
            "--",
            ...SEARCHED,
        ],
        {
            cwd: root,
            encoding: "utf8",
            timeout: timeoutMs,
            maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env },
        }
    );
    if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
        tools.warnings.push({ file: asked, text: "git was not found: only the same folder was searched for imports" });
        return { files: closeBy(tools, dir, near) };
    }

    // 1 is "no line matched".
    if (result.status !== 0 && result.status !== 1) {
        const reason = result.error?.message ?? result.stderr.trim().split("\n")[0];
        return { files: closeBy(tools, dir, near), failed: `git grep: ${reason || "no exit code"}` };
    }

    const listed = result.stdout.split("\0").filter((name) => name.length > 0);
    const planned = [...tools.planned.keys()].filter((abs) => abs.startsWith(`${root}${sep}`) && CODE_FILE.test(abs));
    return { files: [...new Set([...listed.map((name) => join(root, name)), ...planned])] };
};

const moduleOf = (tools: Tools, from: string, specifier: string): { module: string; abs: string | null } | null => {
    const resolved = tools.resolver.resolve(from, specifier);
    if (resolved !== null) {
        return { module: resolved.abs, abs: resolved.abs };
    }

    // A relative path that leads nowhere is a broken import, not a module.
    return specifier.startsWith(".") ? null : { module: specifier.replace(/^node:/, ""), abs: null };
};

/** How other files of `files` import each name today. */
const importersOf = (
    tools: Tools,
    files: string[],
    names: string[],
    late: () => boolean
): Map<string, (Source & { from: string })[]> => {
    const found = new Map<string, (Source & { from: string })[]>();
    const patterns = names.map((name) => ({
        name,
        pattern: new RegExp(
            `\\bimport\\b[^'";]*?${identifierPattern(name)}[^'";]*?\\bfrom\\b\\s*(['"])[^'"\\n]+\\1`,
            "g"
        ),
    }));
    // A package statement that was real in one file counts in the next without a parse: a popular name is in
    // thousands of files. A relative one is parsed each time, because a quoted copy would resolve from that file.
    const read = new Map<string, ImportStatement>();
    for (const from of files) {
        if (late()) {
            break;
        }

        const text = readSource(tools, from);
        if (text === null) {
            continue;
        }

        const matches = patterns.flatMap(({ name, pattern }) =>
            text.includes(name) ? [...text.matchAll(pattern)].map((match) => ({ name, match })) : []
        );
        if (matches.length === 0) {
            continue;
        }

        let statements = matches.flatMap(({ match }) => read.get(match[0]) ?? []);
        if (statements.length !== matches.length) {
            // Only the text up to the last candidate statement is parsed.
            const end = Math.max(...matches.map(({ match }) => match.index + match[0].length));
            const newline = text.indexOf("\n", end);
            const head = newline === -1 ? text : text.slice(0, newline);
            statements = parseImports(head).filter((statement) => statement.keyword === "import");
            for (const statement of statements) {
                const match = matches.find((candidate) => statement.text.startsWith(candidate.match[0]));
                if (match !== undefined && !statement.specifier.startsWith(".")) {
                    read.set(match.match[0], statement);
                }
            }
        }

        for (const name of new Set(matches.map((match) => match.name))) {
            for (const statement of statements) {
                const entry = statement.named?.find((named) => named.local === name && named.imported === name);
                const kind: BindingKind | null =
                    entry !== undefined
                        ? "named"
                        : statement.defaultName === name
                          ? "default"
                          : statement.namespace === name
                            ? "namespace"
                            : null;
                const module = kind === null ? null : moduleOf(tools, from, statement.specifier);
                if (kind === null || module === null) {
                    continue;
                }

                const typeOnly = statement.typeOnly || (entry !== undefined && /^type\s/.test(entry.raw));
                const source = { ...module, kind, specifier: statement.specifier, typeOnly, from };
                found.set(name, [...(found.get(name) ?? []), source]);
            }
        }
    }

    return found;
};

/** The files of `files` that declare and export each name. */
const exportersOf = (tools: Tools, files: string[], names: string[], late: () => boolean): Map<string, Source[]> => {
    const found = new Map<string, Source[]>();
    for (const abs of files) {
        if (late()) {
            break;
        }

        const text = readSource(tools, abs);
        if (text === null || !/\bexport\b/.test(text)) {
            continue;
        }

        for (const name of names.filter((wanted) => text.includes(wanted))) {
            const word = identifierPattern(name);
            const asDefault = new RegExp(
                `\\bexport\\s+default\\s+(?:(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|class)\\s+${word}|${word}\\s*;)`
            ).test(text);
            const mayBeNamed = new RegExp(
                `\\bexport\\b[^\\n=(]*${word}|\\bexport\\s*(?:type\\s*)?\\{[^}]*${word}`
            ).test(text);
            if (!asDefault && !mayBeNamed) {
                continue;
            }

            const declared = tools.reader.declarations(text, abs).names.get(name);
            const renamed = new RegExp(`\\bexport\\s*(?:type\\s*)?\\{[^}]*${word}\\s+as\\b`).test(text);
            if (!asDefault && (declared?.exported !== true || renamed)) {
                continue;
            }

            const source: Source = {
                module: abs,
                abs,
                specifier: "",
                kind: asDefault ? "default" : "named",
                typeOnly: declared?.typeOnly === true,
            };
            found.set(name, [...(found.get(name) ?? []), source]);
        }
    }

    return found;
};

/** The extension relative imports of this file carry, `""` for none. */
const writtenExtension = (statements: ImportStatement[]): string =>
    statements
        .filter((statement) => statement.specifier.startsWith("."))
        .map((statement) => statement.specifier.match(/\.(?:[mc]?[jt]s|[jt]sx)$/)?.[0])
        .find((extension) => extension !== undefined) ?? "";

const relativeTo = (tools: Tools, target: Analysis, abs: string): string => {
    const specifier = tools.resolver.specifierFor(target.file.abs, abs, {
        kind: "relative",
        ext: writtenExtension(target.statements),
    });
    return toPosix(specifier).replace(/^(\.{1,2}(?:\/.*)?)\/index$/, "$1");
};

/** The folder of the nearest package.json at or above a file, `null` when there is none. */
const packageOf = (abs: string): string | null => {
    for (let dir = dirname(abs); ; dir = dirname(dir)) {
        if (existsSync(join(dir, "package.json"))) {
            return dir;
        }

        if (dir === dirname(dir)) {
            return null;
        }
    }
};

/** The spelling this file uses for a module the repository knows: a package or alias as written, else relative. */
const spellingFor = (tools: Tools, target: Analysis, sources: Source[]): string => {
    const counts = new Map<string, number>();
    for (const source of sources) {
        const { specifier, abs } = source;
        if (specifier === "" || specifier.startsWith(".")) {
            continue;
        }

        if (abs === null || tools.resolver.resolve(target.file.abs, specifier)?.abs === abs) {
            counts.set(specifier, (counts.get(specifier) ?? 0) + 1);
        }
    }

    const best = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    const abs = sources[0].abs;
    return best ?? (abs === null ? sources[0].specifier : relativeTo(tools, target, abs));
};

/** A name whose import this run removed comes back from the module it came from, or not at all. */
const restoredSource = (
    tools: Tools,
    target: Analysis,
    missing: Missing,
    { specifier, kind, imported, attributes }: RemovedImport
): Addition | null => {
    const found = moduleOf(tools, target.file.abs, specifier);
    let why: string | null = null;
    if (found === null) {
        why = "which does not resolve from here";
    } else if (attributes !== undefined) {
        why = "with import attributes";
    } else if (found.abs !== null && kind !== "namespace" && !exportsName(tools, found.abs, imported)) {
        why = "which no longer exports it";
    }

    if (found === null || why !== null) {
        tools.warnings.push({
            file: target.file.file,
            line: missing.line,
            text: `${missing.name} was imported from ${JSON.stringify(specifier)}, ${why}: not imported, add the one you mean`,
        });
        return null;
    }

    const { name, typeOnly } = missing;
    return { name, imported: kind === "named" ? imported : name, kind, module: found.module, specifier, typeOnly };
};

const chooseSource = (
    tools: Tools,
    target: Analysis,
    missing: Missing,
    importers: (Source & { from: string })[],
    exporters: Source[]
): Addition | null => {
    if (missing.removed !== undefined) {
        return restoredSource(tools, target, missing, missing.removed);
    }

    const own = target.file.abs;
    // A package or alias spelling names what it resolves to from this file, not from the file that wrote it:
    // another tsconfig can point the same words elsewhere.
    const read = importers
        .filter((source) => source.from !== own)
        .map((source) => {
            if (source.specifier.startsWith(".")) {
                return { source, foreign: false };
            }

            const here = { ...source, ...moduleOf(tools, own, source.specifier) };
            // An alias of another tsconfig: it named a file there and names nothing from this one.
            const foreign = source.abs !== null && here.abs === null;
            return { source: foreign ? source : here, foreign };
        })
        .filter(({ source }) => source.abs !== own);
    const usable = read.filter(({ foreign }) => !foreign);
    const fromElsewhere = (usable.length > 0 ? usable : read).map(({ source }) => source);
    const declaring = exporters.filter(
        (source) => source.abs !== own && (TEST_FILE.test(own) || !TEST_FILE.test(source.module))
    );
    const sources: Source[] = fromElsewhere.length > 0 ? fromElsewhere : declaring;
    if (sources.length === 0) {
        return null;
    }

    const modules = [...new Set(sources.map((source) => source.module))];
    if (modules.length > 1) {
        const names = modules.map((module) =>
            JSON.stringify(
                spellingFor(
                    tools,
                    target,
                    sources.filter((source) => source.module === module)
                )
            )
        );
        const verb = fromElsewhere.length > 0 ? "is imported here from" : "is exported by";
        tools.warnings.push({
            file: target.file.file,
            line: missing.line,
            text: `${missing.name} ${verb} ${names.join(" and ")}: not imported, add the one you mean`,
        });
        return null;
    }

    const specifier = spellingFor(tools, target, sources);
    const abs = sources[0].abs;
    if (abs !== null && specifier.startsWith("../") && packageOf(own) !== packageOf(abs)) {
        // A path that climbs out of the package works on this disk and breaks the package for everyone else.
        tools.warnings.push({
            file: target.file.file,
            line: missing.line,
            text: `${missing.name} is only in ${JSON.stringify(specifier)}, which is another package: not imported, add the one you mean`,
        });
        return null;
    }

    const kinds = new Map<BindingKind, number>();
    for (const source of sources) {
        kinds.set(source.kind, (kinds.get(source.kind) ?? 0) + 1);
    }

    return {
        name: missing.name,
        kind: [...kinds].sort((a, b) => b[1] - a[1])[0][0],
        module: modules[0],
        specifier,
        typeOnly: missing.typeOnly,
    };
};

/** How a type is marked here: `import type {}`, `{ type X }`, or not at all. */
type TypeMarker = "statement" | "inline" | null;

const markerOf = (statements: ImportStatement[]): TypeMarker => {
    if (statements.some((statement) => statement.typeOnly && statement.keyword === "import")) {
        return "statement";
    }

    return statements.some((statement) => statement.named?.some((entry) => /^type\s/.test(entry.raw)))
        ? "inline"
        : null;
};

const typeMarker = (tools: Tools, target: Analysis): TypeMarker => {
    const own = markerOf(target.statements);
    if (own !== null) {
        return own;
    }

    for (const abs of neighbours(tools, dirname(target.file.abs)).slice(0, MAX_NEIGHBOURS)) {
        const text = abs === target.file.abs ? null : readSource(tools, abs);
        const marker = text === null ? null : markerOf(parseImports(text));
        if (marker !== null) {
            return marker;
        }
    }

    return null;
};

/**
 * Whether `abs` is loaded for what it does: it has a statement of its own at the top level (`registerAll();`). A
 * variable that only builds its value (`const log = logger.scoped("x")`) is there for its importers, and the last use
 * of the import is gone, so a bare import of such a module is a line the caller has to delete by hand.
 */
const runsAtLoad = (tools: Tools, abs: string): boolean =>
    CODE_FILE.test(abs) &&
    !DECLARATION_FILE.test(abs) &&
    !abs.includes(`${sep}node_modules${sep}`) &&
    runsAtLoadText(readSource(tools, abs) ?? "", { initializers: false });

const specifierEntry = ({ name, imported = name }: Addition, typed: boolean): NamedSpecifier => {
    const binding = imported === name ? name : `${imported} as ${name}`;
    return { raw: typed ? `type ${binding}` : binding, imported, local: name };
};

/** One statement as this run leaves it. */
interface Draft {
    statement: ImportStatement;
    named: NamedSpecifier[] | undefined;
    defaultName: string | undefined;
    namespace: string | undefined;
    typeOnly: boolean;
    notes: string[];
}

const isEmpty = (draft: Draft): boolean =>
    draft.defaultName === undefined && draft.namespace === undefined && (draft.named?.length ?? 0) === 0;

const hasValue = (draft: Pick<ImportStatement, "typeOnly" | "defaultName" | "namespace" | "named">): boolean =>
    !draft.typeOnly &&
    (draft.defaultName !== undefined ||
        draft.namespace !== undefined ||
        (draft.named ?? []).some((entry) => !/^type\s/.test(entry.raw)));

const trimStatement = (draft: Draft, target: Analysis): void => {
    const gone: string[] = [];
    const leaves = (name: string | undefined): boolean => {
        if (name === undefined || !target.unused.has(name)) {
            return false;
        }

        gone.push(name);
        return true;
    };

    if (leaves(draft.defaultName)) {
        draft.defaultName = undefined;
    }

    if (leaves(draft.namespace)) {
        draft.namespace = undefined;
    }

    if (draft.named !== undefined) {
        draft.named = draft.named.filter((entry) => !leaves(entry.local));
    }

    if (gone.length > 0) {
        const quote = draft.statement.quote;
        draft.notes.push(
            `removed the unused import of ${gone.join(", ")} from ${quote}${draft.statement.specifier}${quote}`
        );
    }
};

const upgradeStatement = (draft: Draft, target: Analysis): void => {
    const upgraded = (name: string | undefined): boolean => name !== undefined && target.upgraded.has(name);
    const entries = draft.named ?? [];
    const names = [draft.defaultName, draft.namespace, ...entries.map((entry) => entry.local)].filter(upgraded);
    if (names.length === 0) {
        return;
    }

    const wasTypeOnly = draft.typeOnly;
    draft.typeOnly = false;
    draft.named = draft.named?.map((entry) => {
        if (upgraded(entry.local)) {
            return { ...entry, raw: entry.raw.replace(/^type\s+/, "") };
        }

        // The others stay types, now marked one by one.
        return wasTypeOnly && !/^type\s/.test(entry.raw) ? { ...entry, raw: `type ${entry.raw}` } : entry;
    });
    const quote = draft.statement.quote;
    draft.notes.push(`made ${names.join(", ")} from ${quote}${draft.statement.specifier}${quote} a value import`);
};

/** Puts the addition into a statement that imports the same module already. */
const joinStatement = (
    tools: Tools,
    target: Analysis,
    drafts: Draft[],
    addition: Addition,
    marker: TypeMarker
): boolean => {
    if (addition.kind === "namespace") {
        return false;
    }

    const candidates = drafts.filter(
        (draft) =>
            draft.statement.keyword === "import" &&
            draft.statement.attributes === undefined &&
            draft.namespace === undefined &&
            moduleOf(tools, target.file.abs, draft.statement.specifier)?.module === addition.module &&
            (addition.typeOnly || !draft.typeOnly) &&
            (addition.kind === "named"
                ? !(draft.typeOnly && draft.defaultName !== undefined)
                : draft.defaultName === undefined && !draft.typeOnly)
    );
    const draft = candidates.find((candidate) => candidate.typeOnly === addition.typeOnly) ?? candidates[0];
    if (draft === undefined) {
        return false;
    }

    if (addition.kind === "default") {
        draft.defaultName = addition.name;
    } else {
        const typed = addition.typeOnly && !draft.typeOnly && marker !== null;
        draft.named = mergeNamed(draft.named ?? [], [specifierEntry(addition, typed)]);
    }

    const quote = draft.statement.quote;
    draft.notes.push(`added ${addition.name} to the import from ${quote}${draft.statement.specifier}${quote}`);
    return true;
};

interface TextStyle {
    quote: string;
    semicolon: boolean;
    width?: number;
    indent: string;
    trailingComma: boolean;
}

const styleOf = (target: Analysis): TextStyle => {
    const { after, abs } = target.file;
    const style = fileStyle(abs, after, target.statements);
    if (target.statements.length > 0) {
        return style;
    }

    const single = after.match(/'[^'\n]*'/g)?.length ?? 0;
    const double = after.match(/"[^"\n]*"/g)?.length ?? 0;
    return { ...style, quote: single > double ? "'" : '"', semicolon: after.trim() === "" || /;[ \t]*$/m.test(after) };
};

const layoutOf = (style: TextStyle, statement?: ImportStatement) => ({
    quote: statement?.quote ?? style.quote,
    semicolon: statement?.semicolon ?? style.semicolon,
    multiline: style.width === undefined ? (statement?.multiline ?? false) : ("auto" as const),
    ...(style.width === undefined ? {} : { width: style.width }),
    indent: statement?.multiline ? statement.indent : style.indent,
    trailingComma: statement?.multiline ? statement.trailingComma : style.trailingComma,
});

/** The new statements, one per module (a namespace import gets its own). */
const newStatements = (
    additions: Addition[],
    style: TextStyle,
    marker: TypeMarker
): { specifier: string; text: string }[] => {
    const groups = new Map<string, Addition[]>();
    for (const addition of additions) {
        let key = addition.kind === "namespace" ? `*${addition.name}` : addition.module;
        // One import clause holds one default binding: a second one needs a statement of its own.
        if (addition.kind === "default" && groups.get(key)?.some((other) => other.kind === "default")) {
            key = `${key}\0${addition.name}`;
        }

        groups.set(key, [...(groups.get(key) ?? []), addition]);
    }

    // `import type` takes a default binding or named ones, never both.
    const statements = [...groups.values()].flatMap((group) => {
        const split =
            marker === "statement" &&
            group.every((addition) => addition.typeOnly) &&
            group.some((addition) => addition.kind === "default") &&
            group.some((addition) => addition.kind === "named");
        return split
            ? [group.filter((one) => one.kind === "default"), group.filter((one) => one.kind !== "default")]
            : [group];
    });

    return statements.map((group) => {
        const typeOnly = marker === "statement" && group.every((addition) => addition.typeOnly);
        const named = group
            .filter((addition) => addition.kind === "named")
            .map((addition) => specifierEntry(addition, addition.typeOnly && !typeOnly && marker !== null));
        const head = {
            keyword: "import",
            typeOnly,
            defaultName: group.find((addition) => addition.kind === "default")?.name,
            namespace: group.find((addition) => addition.kind === "namespace")?.name,
        };
        const { specifier } = group[0];
        const list = named.length === 0 ? undefined : mergeNamed([], named);
        return { specifier, text: renderStatement(head, list, specifier, layoutOf(style)) };
    });
};

const lineStartOf = (text: string, offset: number): number => text.lastIndexOf("\n", offset - 1) + 1;

const lineEndOf = (text: string, offset: number): number => {
    const newline = text.indexOf("\n", offset);
    if (newline === -1) {
        return text.length;
    }

    return text[newline - 1] === "\r" ? newline - 1 : newline;
};

/** Where a statement goes in front of another one: above the `//` lines that belong to that one. */
const insertionBefore = (text: string, offset: number): number => {
    let at = lineStartOf(text, offset);
    while (at > 0) {
        const previous = lineStartOf(text, at - 1);
        const line = text
            .slice(previous, at)
            .replace(/^\uFEFF/, "")
            .trim();
        if (!line.startsWith("//") || line.includes("@ts-")) {
            break;
        }

        at = previous;
    }

    return at === 0 && text.startsWith("\uFEFF") ? 1 : at;
};

/** Where the first import of a file goes: under a shebang, directives and a file comment that stands apart. */
export const topOf = (text: string): number => {
    const head = /^\uFEFF?(?:#![^\n]*\n)?(?:[ \t]*(['"])use [\w ]+\1;?[ \t]*\r?\n)*/.exec(text)?.[0] ?? "";
    const apart = /^(?:\s*(?:\/\*(?:[^*]|\*(?!\/))*\*\/|(?:\/\/[^\n]*\n)+)[ \t]*\r?\n(?:[ \t]*\r?\n)+)+/.exec(
        text.slice(head.length)
    );
    const blank = /^(?:[ \t]*\r?\n)*/.exec(text.slice(head.length + (apart?.[0].length ?? 0)))?.[0] ?? "";
    return head.length + (apart?.[0].length ?? 0) + blank.length;
};

interface PlanOptions {
    /** Modules to load for what they do, with no name. */
    bare?: string[];
    /** The caller said "type", so it is marked even where no file nearby shows how. */
    markTypes?: boolean;
}

const planFile = (
    tools: Tools,
    target: Analysis,
    additions: Addition[],
    { bare = [], markTypes = false }: PlanOptions = {}
): Edit[] => {
    const { after } = target.file;
    const eol = dominantEol(after);
    const style = styleOf(target);
    const marker = additions.some((addition) => addition.typeOnly)
        ? (typeMarker(tools, target) ?? (markTypes ? "statement" : null))
        : null;
    const drafts: Draft[] = target.statements
        .filter((statement) => statement.keyword === "import")
        .map((statement) => ({
            statement,
            named: statement.named,
            defaultName: statement.defaultName,
            namespace: statement.namespace,
            typeOnly: statement.typeOnly,
            notes: [],
        }));
    for (const draft of drafts) {
        trimStatement(draft, target);
        // Before the additions: a value can join a statement only once it is no type import.
        upgradeStatement(draft, target);
    }

    const fresh = additions.filter((addition) => !joinStatement(tools, target, drafts, addition, marker));
    const before = new Map<number, string[]>();
    const behind = new Map<number, string[]>();
    const top: string[] = [];
    const statements = drafts.map((draft) => draft.statement);
    const loads = bare.map((specifier) => ({
        specifier,
        text: `import ${style.quote}${specifier}${style.quote}${style.semicolon ? ";" : ""}`,
    }));
    const ordered = [...newStatements(fresh, style, marker), ...loads].sort(
        (a, b) =>
            Number(a.specifier.startsWith(".")) - Number(b.specifier.startsWith(".")) ||
            a.specifier.localeCompare(b.specifier)
    );
    for (const created of ordered) {
        const where = placement({ statements }, { keyword: "import", specifier: created.specifier });
        if (where.index === -1) {
            top.push(created.text);
            continue;
        }

        const bucket = where.before ? before : behind;
        bucket.set(where.index, [...(bucket.get(where.index) ?? []), created.text]);
    }

    const added = (texts: string[]): string[] =>
        texts.map((text) => `added ${text.replace(/\s*\n\s*/g, " ").replace(/;$/, "")}`);
    const block = (texts: string[]): string => texts.join("\n").replaceAll("\n", eol);
    const edits: Edit[] = [];
    for (const [index, draft] of drafts.entries()) {
        const { statement } = draft;
        const changed = draft.notes.length > 0;
        const above = before.get(index) ?? [];
        const below = behind.get(index) ?? [];
        let own: string[] | null = null;
        if (changed) {
            const abs = moduleOf(tools, target.file.abs, statement.specifier)?.abs ?? null;
            const bare = `import ${statement.quote}${statement.specifier}${statement.quote}${statement.attributes === undefined ? "" : ` ${statement.attributes}`}${statement.semicolon ? ";" : ""}`;
            const lostLoad = hasValue(statement) && !hasValue(draft) && abs !== null && runsAtLoad(tools, abs);
            const rendered = isEmpty(draft)
                ? []
                : [
                      renderStatement(
                          { ...statement, ...draft, keyword: "import" },
                          draft.named,
                          statement.specifier,
                          layoutOf(style, statement)
                      ),
                  ];
            own = lostLoad ? [bare, ...rendered] : rendered;
            if (lostLoad) {
                draft.notes.push(`kept ${bare.replace(/;$/, "")}: the module runs code at load`);
            }
        }

        if (own !== null && own.length === 0 && above.length + below.length === 0) {
            const lead = after.slice(lineStartOf(after, statement.start), statement.start).replace(/^\uFEFF/, "");
            const alone = lead === "" && after.slice(statement.end, lineEndOf(after, statement.end)).trim() === "";
            const newline = after.indexOf("\n", statement.end);
            edits.push({
                start: statement.start,
                end: alone && newline !== -1 ? newline + 1 : statement.end,
                text: "",
                notes: draft.notes,
            });
            continue;
        }

        if (own !== null && own.length === 0) {
            // The statement goes and new ones come to the same place.
            edits.push({
                start: statement.start,
                end: statement.end,
                text: block([...above, ...below]),
                notes: [...draft.notes, ...added([...above, ...below])],
            });
            continue;
        }

        if (own !== null) {
            edits.push({ start: statement.start, end: statement.end, text: block(own), notes: draft.notes });
        }

        if (above.length > 0) {
            const at = insertionBefore(after, statement.start);
            edits.push({ start: at, end: at, text: `${block(above)}${eol}`, notes: added(above) });
        }

        if (below.length > 0) {
            const at = lineEndOf(after, statement.end);
            edits.push({ start: at, end: at, text: `${eol}${block(below)}`, notes: added(below) });
        }
    }

    if (top.length > 0) {
        const at = topOf(after);
        const spaced = at === after.length ? eol : `${eol}${eol}`;
        edits.push({ start: at, end: at, text: `${block(top)}${spaced}`, notes: added(top) });
    }

    return edits;
};

const applyEdits = (file: PlannedFile, edits: Edit[]): { content: string; changes: CheckNote[] } => {
    const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
    let content = "";
    let done = 0;
    const notes: { offset: number; text: string }[] = [];
    for (const edit of ordered) {
        content += file.after.slice(done, edit.start);
        notes.push(...edit.notes.map((text) => ({ offset: content.length, text })));
        content += edit.text;
        done = Math.max(done, edit.end);
    }

    content += file.after.slice(done);
    // A removed first import leaves its blank line at the top of the file.
    if (!/^\uFEFF?\r?\n/.test(file.after)) {
        content = content.replace(/^(\uFEFF?)(?:\r?\n)+/, "$1");
    }

    return {
        content,
        changes: notes.map((note) => ({ file: file.file, line: lineOf(content, note.offset), text: note.text })),
    };
};

/** `a`, `a as b` or `default as b`; null for anything else. */
const readName = (text: string): { imported: string; local: string } | null => {
    const [, imported, local] =
        /^([\p{ID_Start}$_][\p{ID_Continue}$]*)(?:\s+as\s+([\p{ID_Start}$_][\p{ID_Continue}$]*))?$/u.exec(
            text.trim()
        ) ?? [];
    return imported === undefined ? null : { imported, local: local ?? imported };
};

/**
 * What an `imports` key asks for, merged into the import lines of `text`. A name that is there already stays as it is,
 * but a type import becomes a value import when the name is asked for as a value. A name that something else binds is a
 * problem and nothing changes. Read with patterns: loading the compiler costs more than the edit.
 */
export const mergeImports = ({
    abs,
    text,
    requests,
}: {
    abs: string;
    text: string;
    requests: ImportRequest[];
}): { content: string } | { problem: string } => {
    const statements = textReader.imports(text, abs);
    if (/\.c?jsx?$/i.test(abs) && statements.length === 0 && /\brequire\s*\(|\bmodule\.exports\b/.test(text)) {
        return { problem: "a CommonJS file takes no import line; write the require yourself" };
    }

    const resolver = createResolver();
    const tools: Tools = {
        reader: textReader,
        // A module that this run creates is not on the disk yet: its path still says which one it is.
        resolver: {
            ...resolver,
            resolve: (from, specifier) =>
                resolver.resolve(from, specifier) ??
                (specifier.startsWith(".")
                    ? { abs: join(dirname(from), specifier), via: { kind: "relative", ext: "" } }
                    : null),
        },
        planned: new Map([[abs, text]]),
        warnings: [],
    };
    const moduleAt = (specifier: string): string => moduleOf(tools, abs, specifier)?.module ?? specifier;
    const bound = boundNames(tools, text, abs).all;
    const bindings = bindingsOf(tools, text, abs);
    const typed = new Set(
        statements.flatMap((statement) =>
            [
                ...(statement.named ?? []).filter((entry) => statement.typeOnly || /^type\s/.test(entry.raw)),
                ...[statement.defaultName, statement.namespace].flatMap((local) =>
                    statement.typeOnly && local !== undefined ? [{ local }] : []
                ),
            ].map((entry) => entry.local)
        )
    );
    const additions: Addition[] = [];
    const bare: string[] = [];
    const code = maskNonCode(text);
    const sideEffects = [...text.matchAll(/^[ \t]*import[ \t]*(['"])([^'"\n]+)\1/gm)].flatMap((match) =>
        code[match.index + match[0].indexOf("import")] === "i" ? [match[2]] : []
    );
    const upgraded = new Set<string>();
    for (const { from, names = [], types = [], default: defaultName, namespace } of requests) {
        const module = moduleAt(from);
        const wanted: { name: string; kind: BindingKind; typeOnly: boolean }[] = [
            ...(defaultName === undefined ? [] : [{ name: defaultName, kind: "default" as const, typeOnly: false }]),
            ...(namespace === undefined ? [] : [{ name: namespace, kind: "namespace" as const, typeOnly: false }]),
            ...names.map((name) => ({
                name: name.replace(/^type\s+/, ""),
                kind: "named" as const,
                typeOnly: /^type\s/.test(name),
            })),
            ...types.map((name) => ({ name, kind: "named" as const, typeOnly: true })),
        ];
        if (wanted.length === 0) {
            // A type statement is gone at run time, so it loads nothing.
            const loaded =
                statements.some(
                    (statement) =>
                        !statement.typeOnly &&
                        (hasValue(statement) || statement.star || !statement.named?.length) &&
                        moduleAt(statement.specifier) === module
                ) || sideEffects.some((specifier) => moduleAt(specifier) === module);
            if (!loaded) {
                bare.push(from);
            }
        }

        for (const { name: written, kind, typeOnly } of wanted) {
            const name = readName(written);
            if (name === null || (kind !== "named" && name.imported !== name.local)) {
                return { problem: `"${written}" is no name to import; write "name" or "name as alias"` };
            }

            if (typeOnly && /\.[mc]?jsx?$/i.test(abs)) {
                return { problem: `a JavaScript file imports no types (${written})` };
            }

            const { local } = name;
            const imported = kind === "default" ? "default" : kind === "namespace" ? local : name.imported;
            const there = bindings.get(local);
            if (there !== undefined) {
                const same = moduleAt(there.specifier) === module && there.imported === imported;
                if (!same || (there.kind === "namespace") !== (kind === "namespace")) {
                    return { problem: `${local} is imported from "${there.specifier}" already` };
                }

                if (!typeOnly && typed.has(local)) {
                    upgraded.add(local);
                }

                continue;
            }

            if (bound.has(local)) {
                return { problem: `${local} is declared in this file already` };
            }

            const twin = additions.find((addition) => addition.name === local);
            if (twin === undefined) {
                additions.push({ name: local, imported, kind, module, specifier: from, typeOnly });
            } else if (twin.module !== module || twin.imported !== imported) {
                return { problem: `${local} is asked for from two modules` };
            } else if ((twin.kind === "namespace") !== (kind === "namespace")) {
                return { problem: `${local} is asked for as a namespace and as a name` };
            } else if (!typeOnly) {
                twin.typeOnly = false;
            }
        }
    }

    const file: PlannedFile = { file: abs, abs, before: text, after: text };
    const target: Analysis = { file, statements, missing: [], unused: new Set(), upgraded };
    return { content: applyEdits(file, planFile(tools, target, additions, { bare, markTypes: true })).content };
};
export const fixImports = async (input: CheckInput): Promise<PrewriteResult> => {
    const result: PrewriteResult = { contents: new Map(), changes: [], warnings: [] };
    const eligible = input.files.filter(
        (file) => CODE_FILE.test(file.abs) && !DECLARATION_FILE.test(file.abs) && file.after !== file.before
    );
    if (eligible.length === 0) {
        return result;
    }

    const { reader, fallback } = selectTsReader();
    if (reader.kind !== "compiler") {
        result.warnings.push({
            file: eligible[0].file,
            text: `imports not checked: ${fallback ?? "no TypeScript compiler reader"}`,
        });
        return result;
    }

    const planned = new Map(input.files.map((file) => [file.abs, file.after]));
    const tools: Tools = {
        reader,
        resolver: createResolver(new Set(planned.keys())),
        planned,
        warnings: result.warnings,
    };
    const { deadline = Number.POSITIVE_INFINITY } = input;
    const late = (): boolean => Date.now() >= deadline;
    const unknown = (file: string): void => {
        result.warnings.push({
            file,
            text: "imports unknown: the time limit of the run ran out, so it is written as you gave it",
        });
    };
    const analyses = eligible.flatMap((file) => {
        if (late()) {
            unknown(file.file);
            return [];
        }

        return analyse(tools, file) ?? [];
    });
    // Without the global names, `Record` and a missing import look the same.
    const wanting = analyses.find((analysis) => analysis.missing.length > 0);
    if (wanting !== undefined && libraryGlobals() === null) {
        result.warnings.push({
            file: wanting.file.file,
            text: "imports not added: the compiler's lib files were not found, so a global name cannot be told apart",
        });
        for (const analysis of analyses) {
            analysis.missing = [];
        }
    }

    // One search per repository for all the names together.
    const places = new Map<
        string,
        { root: string | null; dir: string; asked: string; names: Set<string>; near: string[] }
    >();
    const placeOf = (analysis: Analysis): { root: string | null; dir: string; key: string } => {
        const dir = dirname(analysis.file.abs);
        const root = repositoryOf(dir);
        return { root, dir, key: root ?? dir };
    };
    for (const analysis of analyses) {
        if (analysis.missing.length === 0) {
            continue;
        }

        const { root, dir, key } = placeOf(analysis);
        const place = places.get(key) ?? { root, dir, asked: analysis.file.file, names: new Set<string>(), near: [] };
        for (const { name } of analysis.missing) {
            place.names.add(name);
        }

        place.near.push(
            ...analysis.statements.flatMap(({ specifier }) => moduleOf(tools, analysis.file.abs, specifier)?.abs ?? [])
        );

        places.set(key, place);
    }

    interface Known {
        /** The files that name one of the names, or null when the repository was not searched. */
        files: string[] | null;
        failed?: string;
        /** The time limit ran out before the search was done. */
        cut?: true;
        importers: Map<string, (Source & { from: string })[]>;
        exporters: Map<string, Source[]>;
    }
    const knowledge = new Map(
        [...places].map(([key, place]): [string, Known] => {
            const names = [...place.names];
            const cut: Known = { files: null, cut: true, importers: new Map(), exporters: new Map() };
            if (late()) {
                return [key, cut];
            }

            // At least 1 ms: a timeout of 0 is none.
            const timeoutMs = Math.max(1, Math.min(SEARCH_TIMEOUT_MS, Math.ceil(deadline - Date.now())));
            const { files, failed } = searchFiles(tools, { ...place, names, timeoutMs });
            if (late()) {
                return [key, cut];
            }

            const importers = importersOf(tools, files, names, late);
            const unimported = names.filter((name) => !importers.has(name));
            const exporters = exportersOf(tools, files, unimported, late);
            // A scan that stopped early can have missed the right module.
            if (late()) {
                return [key, cut];
            }

            const whole = place.root !== null && failed === undefined;
            return [key, { files: whole ? files : null, failed, importers, exporters }];
        })
    );

    for (const analysis of analyses) {
        const known = analysis.missing.length === 0 ? undefined : knowledge.get(placeOf(analysis).key);
        if (known?.cut || late()) {
            unknown(analysis.file.file);
            continue;
        }

        const additions: Addition[] = [];
        if (known !== undefined) {
            const unsearched: Missing[] = [];
            for (const missing of analysis.missing) {
                const warned = result.warnings.length;
                const addition = chooseSource(
                    tools,
                    analysis,
                    missing,
                    known.importers.get(missing.name) ?? [],
                    known.exporters.get(missing.name) ?? []
                );
                if (addition !== null) {
                    additions.push(addition);
                } else if (result.warnings.length > warned) {
                } else if (known.failed !== undefined) {
                    unsearched.push(missing);
                } else if (
                    known.files !== null &&
                    !known.files.some(
                        (abs) => abs !== analysis.file.abs && readSource(tools, abs)?.includes(missing.name) === true
                    )
                ) {
                    // A name that another file has can be an ambient one, so only a name nobody has is told.
                    result.warnings.push({
                        file: analysis.file.file,
                        line: missing.line,
                        text: `${missing.name} is not declared or imported, and no other file of the repository has it`,
                    });
                }
            }

            if (unsearched.length > 0) {
                const names = unsearched.map((missing) => missing.name).join(", ");
                result.warnings.push({
                    file: analysis.file.file,
                    line: unsearched[0].line,
                    text: `${names} not imported: the repository was not searched (${known.failed}), only the same folder, the files of this run and the modules this file imports`,
                });
            }
        }

        const edits = planFile(tools, analysis, additions);
        if (edits.length === 0) {
            continue;
        }

        const { content, changes } = applyEdits(analysis.file, edits);
        result.contents.set(analysis.file.abs, content);
        result.changes.push(...changes);
    }

    return result;
};
