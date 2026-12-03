import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, posix } from "node:path";

export type Role = "source" | "test" | "mock" | "fixture" | "generated" | "manifest" | "lock";

export interface Ref {
    spec: string;
    kind: "import" | "export" | "require" | "dynamic" | "mock" | "actual";
    /** Imported names; null = the whole module (namespace, star, require, mock). */
    names: string[] | null;
    line: number;
}

export interface Unit {
    /** `name`, or `Parent.member` for a member. */
    key: string;
    name: string;
    parent: string | null;
    parentKind: string | null;
    kind: string;
    exported: boolean;
    /** The skeleton hash: own name blanked, body included. */
    print: string;
    signature: string;
    start: number;
    end: number;
    /** A list entry (`export { a as b }`) that re-exports a declaration of this file: the declaration's kind. */
    declKind?: string;
}

export type Resolution = { kind: "file"; path: string } | { kind: "package"; name: string } | { kind: "missing" };

/** A tree seen through its file list; `read` returns a blob's text by path. */
export interface TreeView {
    name: string;
    files: Map<string, string>;
    read(path: string): string | null;
    memo: Map<string, unknown>;
}

export interface Adapter {
    id: string;
    claims(path: string): boolean;
    /** Units of blob files written to disk; a file missing from the answer did not parse. */
    units(blobFiles: string[]): Map<string, Unit[]>;
    refs(text: string): Ref[];
    resolve(spec: string, fromPath: string, tree: TreeView): Resolution;
    role(path: string): Role | null;
}

const LOCK_NAMES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]);

/** Removes `//` and `/* *\/` comments, keeps strings and every newline, so line numbers survive. */
export function stripComments(text: string): string {
    let out = "";
    let i = 0;
    let quote = "";

    while (i < text.length) {
        const c = text[i]!;
        const next = text[i + 1];

        if (quote) {
            out += c;

            if (c === "\\") {
                out += next ?? "";
                i += 2;
                continue;
            }

            if (c === quote || (c === "\n" && quote !== "`")) {
                quote = "";
            }

            i++;
            continue;
        }

        if (c === "/" && next === "/") {
            while (i < text.length && text[i] !== "\n") {
                i++;
            }

            continue;
        }

        if (c === "/" && next === "*") {
            const end = text.indexOf("*/", i + 2);
            const stop = end === -1 ? text.length : end + 2;
            out += text.slice(i, stop).replace(/[^\n]/g, " ");
            i = stop;
            continue;
        }

        if (c === '"' || c === "'" || c === "`") {
            quote = c;
        }

        out += c;
        i++;
    }

    return out;
}

/** One line without its comment; a line that is only a comment comes back empty. */
export function codeOfLine(line: string): string {
    const t = line.trim();

    if (t.startsWith("*") || t.startsWith("/*") || t.startsWith("//")) {
        return "";
    }

    return stripComments(line);
}

function lineStarts(text: string): number[] {
    const starts = [0];

    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
            starts.push(i + 1);
        }
    }

    return starts;
}

function lineAt(starts: number[], index: number): number {
    let lo = 0;
    let hi = starts.length - 1;

    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;

        if (starts[mid]! <= index) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }

    return lo + 1;
}

function clauseNames(clause: string): string[] | null {
    const c = clause.replace(/\btype\s+/g, " ").trim();

    if (/^\*\s*as\s+/.test(c) || c === "*" || /,\s*\*\s*as\s+/.test(c)) {
        return null;
    }

    const names: string[] = [];
    const brace = c.indexOf("{");
    const head = (brace === -1 ? c : c.slice(0, brace)).replace(/,/g, " ").trim();

    if (head) {
        names.push("default");
    }

    if (brace !== -1) {
        const body = c.slice(brace + 1, c.lastIndexOf("}"));

        for (const part of body.split(",")) {
            const name = part
                .trim()
                .split(/\s+as\s+/)[0]!
                .trim();

            if (name) {
                names.push(name);
            }
        }
    }

    return names;
}

const STATIC_REF = /\b(import|export)\s+(?:type\s+)?([\w$*{}\s,]*?)\s*from\s*(['"])([^'"\n]+)\3/g;
const BARE_IMPORT = /\bimport\s*(['"])([^'"\n]+)\1/g;
const CALL_REF =
    /(?<![\w$.])(require|import|jest\.mock|jest\.doMock|jest\.requireActual|vi\.mock)\s*\(\s*(['"`])([^'"`\n]+)\2/g;
const CALL_KIND: Record<string, Ref["kind"]> = {
    require: "require",
    import: "dynamic",
    "jest.mock": "mock",
    "jest.doMock": "mock",
    "vi.mock": "mock",
    "jest.requireActual": "actual",
};

/**
 * The [start, end) spans of string and template-literal text in comment-free code. A template's `${...}`
 * expression is code again, nested to any depth. Each span is sorted by start.
 */
export function stringSpans(code: string): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    const resume: number[] = [];
    let depth = 0;
    let i = 0;
    const readTemplate = (): void => {
        const start = i;

        while (i < code.length) {
            const c = code[i];

            if (c === "\\") {
                i += 2;
            } else if (c === "`") {
                spans.push([start, i]);
                i++;
                return;
            } else if (c === "$" && code[i + 1] === "{") {
                spans.push([start, i]);
                resume.push(depth);
                depth++;
                i += 2;
                return;
            } else {
                i++;
            }
        }

        spans.push([start, i]);
    };

    while (i < code.length) {
        const c = code[i];

        if (c === '"' || c === "'") {
            const start = i++;

            while (i < code.length && code[i] !== c && code[i] !== "\n") {
                i += code[i] === "\\" ? 2 : 1;
            }

            spans.push([start + 1, i]);
            i++;
        } else if (c === "`") {
            i++;
            readTemplate();
        } else if (c === "{") {
            depth++;
            i++;
        } else if (c === "}") {
            depth--;
            i++;

            if (resume.length > 0 && resume.at(-1) === depth) {
                resume.pop();
                readTemplate();
            }
        } else {
            i++;
        }
    }

    return spans;
}

function inSpan(spans: Array<[number, number]>, at: number): boolean {
    let lo = 0;
    let hi = spans.length - 1;

    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [s, e] = spans[mid]!;

        if (at < s) {
            hi = mid - 1;
        } else if (at >= e) {
            lo = mid + 1;
        } else {
            return true;
        }
    }

    return false;
}

/** A scanner over the text, no AST: import/export-from, require, import(), jest.mock, jest.requireActual, vi.mock. */
export function scanRefs(text: string): Ref[] {
    const code = stripComments(text);
    const starts = lineStarts(code);
    const refs: Ref[] = [];
    const quoted = stringSpans(code);

    for (const m of code.matchAll(STATIC_REF)) {
        if (inSpan(quoted, m.index!)) {
            continue;
        }

        refs.push({
            spec: m[4]!,
            kind: m[1] === "export" ? "export" : "import",
            names: clauseNames(m[2]!),
            line: lineAt(starts, m.index! + m[0].length - 1),
        });
    }

    for (const m of code.matchAll(BARE_IMPORT)) {
        if (inSpan(quoted, m.index!)) {
            continue;
        }

        refs.push({ spec: m[2]!, kind: "import", names: [], line: lineAt(starts, m.index!) });
    }

    for (const m of code.matchAll(CALL_REF)) {
        if (inSpan(quoted, m.index!)) {
            continue;
        }

        refs.push({ spec: m[3]!, kind: CALL_KIND[m[1]!]!, names: null, line: lineAt(starts, m.index!) });
    }

    return refs;
}

/** Quoted strings on one line: the specs a line names, also when the import clause spans lines. */
export function quotedSpecs(line: string): string[] {
    return [...line.matchAll(/(['"`])([^'"`\s]+)\1/g)].map((m) => m[2]!);
}

/** `text` without each comma that only a closing `}` or `]` follows; a comma inside a string stays. */
export function withoutTrailingCommas(text: string): string {
    let out = "";
    let inString = false;

    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;

        if (inString) {
            out += c;

            if (c === "\\") {
                out += text[i + 1] ?? "";
                i++;
            } else if (c === '"') {
                inString = false;
            }

            continue;
        }

        if (c === ",") {
            let next = i + 1;

            while (next < text.length && /\s/.test(text[next]!)) {
                next++;
            }

            if (text[next] === "}" || text[next] === "]") {
                continue;
            }
        }

        inString = c === '"';
        out += c;
    }

    return out;
}

function parseJsonc(text: string): unknown {
    try {
        return JSON.parse(withoutTrailingCommas(stripComments(text)));
    } catch {
        return null;
    }
}

interface PathRule {
    prefix: string;
    suffix: string;
    star: boolean;
    targets: string[];
}

function normalize(path: string): string | null {
    const out: string[] = [];

    for (const seg of path.split("/")) {
        if (seg === "..") {
            if (out.length === 0) {
                return null;
            }

            out.pop();
        } else if (seg !== "." && seg !== "") {
            out.push(seg);
        }
    }

    return out.join("/");
}

/** A tsconfig `paths` value as written: entries whose targets are not a string array are left out (unresolved). */
function pathTable(raw: unknown): Record<string, string[]> | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }

    const out: Record<string, string[]> = {};

    for (const [key, targets] of Object.entries(raw)) {
        if (Array.isArray(targets)) {
            out[key] = targets.filter((t): t is string => typeof t === "string");
        }
    }

    return out;
}

/** The `paths` table of the root tsconfig.json of a tree, following `extends` inside the tree. */
function pathRules(tree: TreeView): PathRule[] {
    const cached = tree.memo.get("ts:paths");

    if (cached) {
        return cached as PathRule[];
    }

    let file: string | null = "tsconfig.json";
    let paths: Record<string, string[]> | null = null;
    let pathsDir = "";
    let baseUrl: string | null = null;
    const seen = new Set<string>();

    while (file && !seen.has(file) && tree.files.has(file)) {
        seen.add(file);
        const json = parseJsonc(tree.read(file) ?? "") as {
            extends?: string;
            compilerOptions?: { paths?: unknown; baseUrl?: unknown };
        } | null;
        const current: string = file;
        const dir: string = posix.dirname(current) === "." ? "" : posix.dirname(current);

        const table = pathTable(json?.compilerOptions?.paths);

        if (!paths && table) {
            paths = table;
            pathsDir = dir;
        }

        if (baseUrl === null && typeof json?.compilerOptions?.baseUrl === "string") {
            baseUrl = normalize(posix.join(dir, json.compilerOptions.baseUrl)) ?? "";
        }

        const ext = json?.extends;
        file = typeof ext === "string" && ext.startsWith(".") ? normalize(posix.join(dir, ext)) : null;

        if (file && !file.endsWith(".json")) {
            file = `${file}.json`;
        }
    }

    const root = baseUrl ?? pathsDir;
    const rules: PathRule[] = Object.entries(paths ?? {}).map(([key, targets]) => {
        const star = key.indexOf("*");

        return {
            prefix: star === -1 ? key : key.slice(0, star),
            suffix: star === -1 ? "" : key.slice(star + 1),
            star: star !== -1,
            targets: targets.map((t) => (root ? posix.join(root, t) : t)),
        };
    });
    rules.sort((a, b) => b.prefix.length - a.prefix.length);
    tree.memo.set("ts:paths", rules);

    return rules;
}

const PROBE_EXT = [
    "",
    ".ts",
    ".tsx",
    ".d.ts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
    ...[".web", ".native", ".ios", ".android"].flatMap((p) => [`${p}.ts`, `${p}.tsx`, `${p}.js`, `${p}.jsx`]),
];

/** TypeScript's ESM rule: `./x.js` names `x.ts` (or .tsx, .d.ts) when the emitted file is not in the tree. */
const TS_FOR_JS: Record<string, string[]> = {
    ".js": [".ts", ".tsx", ".d.ts"],
    ".jsx": [".tsx"],
    ".mjs": [".mts", ".d.mts"],
    ".cjs": [".cts", ".d.cts"],
};

function probe(base: string, files: Map<string, string>): string | null {
    const emitted = /\.(js|jsx|mjs|cjs)$/.exec(base);

    if (emitted) {
        const stem = base.slice(0, -emitted[0].length);

        for (const ext of TS_FOR_JS[emitted[0]]!) {
            if (files.has(stem + ext)) {
                return stem + ext;
            }
        }
    }

    for (const ext of PROBE_EXT) {
        if (ext && files.has(base + ext)) {
            return base + ext;
        }

        if (!ext && files.has(base) && /\.[\w]+$/.test(base)) {
            return base;
        }
    }

    for (const ext of PROBE_EXT) {
        if (ext && files.has(`${base}/index${ext}`)) {
            return `${base}/index${ext}`;
        }
    }

    return null;
}

export function packageName(spec: string): string {
    const parts = spec.split("/");

    return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

export function resolveSpec(spec: string, fromPath: string, tree: TreeView): Resolution {
    const key = `r:${fromPath}\0${spec}`;
    const hit = tree.memo.get(key);

    if (hit) {
        return hit as Resolution;
    }

    const answer = resolveUncached(spec.split("?")[0]!, fromPath, tree);
    tree.memo.set(key, answer);

    return answer;
}

function resolveUncached(spec: string, fromPath: string, tree: TreeView): Resolution {
    let candidates: string[] | null = null;

    if (spec.startsWith(".")) {
        const dir = posix.dirname(fromPath);
        const joined = normalize(posix.join(dir === "." ? "" : dir, spec));
        candidates = joined === null ? [] : [joined];
    } else {
        for (const rule of pathRules(tree)) {
            if (!rule.star && spec === rule.prefix) {
                candidates = rule.targets.map((t) => normalize(t) ?? "");
                break;
            }

            if (rule.star && spec.startsWith(rule.prefix) && spec.endsWith(rule.suffix)) {
                const middle = spec.slice(rule.prefix.length, spec.length - rule.suffix.length);
                candidates = rule.targets.map((t) => normalize(t.replace("*", middle)) ?? "");
                break;
            }
        }
    }

    if (candidates === null) {
        return { kind: "package", name: packageName(spec) };
    }

    for (const c of candidates) {
        const found = c ? probe(c, tree.files) : null;

        if (found) {
            return { kind: "file", path: found };
        }
    }

    return { kind: "missing" };
}

/** A stalled parser must not hang the CLI: a chunk that runs longer than this counts as unparsed. */
const SKELETON_TIMEOUT_MS = 120_000;

/** The skeleton of `tools ts skeleton`, one process per chunk of files. */
function skeletonUnits(blobFiles: string[]): Map<string, Unit[]> {
    const result = new Map<string, Unit[]>();
    const byName = new Map(blobFiles.map((f) => [basename(f), f]));
    let chunk: string[] = [];
    let bytes = 0;
    let warned = false;
    const command = process.env.GT_SEMANTICS_TOOLS || "tools";
    const flush = (): void => {
        if (chunk.length === 0) {
            return;
        }

        const r = spawnSync(
            command,
            ["ts", "skeleton", ...chunk, "--include-hash", "--include-names", "--json-compact", "--tests"],
            { encoding: "utf8", maxBuffer: 1 << 30, timeout: SKELETON_TIMEOUT_MS, killSignal: "SIGKILL" }
        );
        chunk = [];
        bytes = 0;

        if (r.error || r.status !== 0) {
            // A parser that did not start is not a file that did not parse: name the cause once.
            if (!warned) {
                warned = true;
                const cause = r.error ? r.error.message : `exit ${r.status}: ${(r.stderr ?? "").split("\n")[0]}`;
                process.stderr.write(`rebase-semantics: parser unavailable (${command} ts skeleton): ${cause}\n`);
            }

            return;
        }

        try {
            const doc = JSON.parse(r.stdout) as {
                cols: string[];
                files: Array<{ file: string; symbols: unknown[][] }>;
            };

            for (const f of doc.files) {
                const path = byName.get(basename(f.file));

                if (path) {
                    result.set(path, untruncate(unitsFromSymbols(doc.cols, f.symbols), path));
                }
            }
        } catch {
            // An unreadable answer leaves the chunk's files out: they count as unparsed.
        }
    };

    for (const f of blobFiles) {
        chunk.push(f);
        bytes += f.length + 1;

        if (bytes > 60_000) {
            flush();
        }
    }

    flush();

    return result;
}

function bindingNames(pattern: string): string[] {
    return pattern
        .replace(/^[{[]|[}\]]$/g, "")
        .split(",")
        .map((p) => {
            const part = p.trim().replace(/^\.\.\./, "");
            const local = part.includes(":") ? part.slice(part.indexOf(":") + 1) : part;

            return local.split("=")[0]!.trim();
        })
        .filter((n) => /^[\w$]+$/.test(n));
}

/**
 * The skeleton cuts a long signature with "…". Rebuild it from the source: the declaration's text up
 * to its body (`=>`, or a `{` that is not a type), or to its end for a type alias.
 */
export function fullSignature(signature: string, source: string): string {
    const prefix = signature.slice(0, -1).replace(/\s+/g, " ").trim();
    const src = source.replace(/\s+/g, " ").trim();

    if (!src.startsWith(prefix)) {
        return signature;
    }

    let depth = 0;
    let quote = "";

    for (let i = 0; i < src.length; i++) {
        const c = src[i]!;

        if (quote) {
            quote = c === quote && src[i - 1] !== "\\" ? "" : quote;
            continue;
        }

        if (c === "'" || c === '"' || c === "`") {
            quote = c;
        } else if (c === "(" || c === "[" || c === "<") {
            depth++;
        } else if ((c === ")" || c === "]" || (c === ">" && src[i - 1] !== "=")) && depth > 0) {
            depth--;
        } else if (i >= prefix.length && depth === 0 && (src.startsWith("=>", i) || c === ";")) {
            return src.slice(0, i).trim();
        } else if (c === "{") {
            const before = src.slice(0, i).trimEnd();

            if (i >= prefix.length && depth === 0 && !/[:=|&<,(]$/.test(before) && !/\btype\b/.test(src.slice(0, 12))) {
                return before;
            }

            depth++;
        } else if (c === "}" && depth > 0) {
            depth--;
        }
    }

    return src;
}

function untruncate(units: Unit[], blobFile: string): Unit[] {
    if (!units.some((u) => u.signature.endsWith("…"))) {
        return units;
    }

    const lines = readFileSync(blobFile, "utf8").split("\n");

    for (const u of units) {
        if (u.signature.endsWith("…")) {
            u.signature = fullSignature(u.signature, lines.slice(u.start - 1, u.end).join("\n"));
        }
    }

    return units;
}

interface ListEntry {
    local: string;
    exported: string;
    from: string | null;
}

/** The entries of `export { a, b as c } [from "x"]` and `export * as ns from "x"`; null for any other row. */
export function listEntries(signature: string): ListEntry[] | null {
    const star = /^export\s+\*\s+as\s+([\w$]+)\s+from\s*(['"])([^'"]+)\2/.exec(signature);

    if (star) {
        return [{ local: "*", exported: star[1]!, from: star[3]! }];
    }

    const list = /^export\s+(?:type\s+)?\{([^}]*)\}\s*(?:from\s*(['"])([^'"]+)\2)?/.exec(signature);

    if (!list) {
        return null;
    }

    return list[1]!
        .split(",")
        .map((e) => e.trim().replace(/^type\s+/, ""))
        .filter(Boolean)
        .map((e) => {
            const [local, exported] = e.split(/\s+as\s+/).map((x) => x.trim());

            return { local: local!, exported: exported ?? local!, from: list[3] ?? null };
        });
}

function shortHash(text: string): string {
    return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** One unit per list entry, pointing at the local declaration it re-exports (its print, signature and lines). */
function entryUnits(row: Unit, entries: ListEntry[], top: Unit[]): Unit[] {
    return entries.map((e) => {
        const decls = e.from ? [] : top.filter((u) => u.name === e.local && u.kind !== "re-export");
        const text = `export { ${e.local === e.exported ? e.local : `${e.local} as ${e.exported}`} }${e.from ? ` from "${e.from}"` : ""}`;
        const unit: Unit = { ...row, key: e.exported, name: e.exported, signature: text, print: shortHash(text) };

        if (decls.length > 0) {
            unit.print = decls.length === 1 ? decls[0]!.print : shortHash(decls.map((d) => d.print).join(","));
            unit.signature = decls.map((d) => d.signature).join("\n");
            unit.start = Math.min(...decls.map((d) => d.start));
            unit.end = Math.max(...decls.map((d) => d.end));
            unit.declKind = decls[0]!.kind;
        }

        return unit;
    });
}

function unitsFromSymbols(cols: string[], symbols: unknown[][]): Unit[] {
    const at = (row: unknown[], col: string): unknown => row[cols.indexOf(col)];
    const units: Unit[] = [];
    const parents: Array<{ key: string; kind: string; exported: boolean }> = [];
    const lists: Array<{ unit: Unit; entries: ListEntry[] }> = [];

    for (const row of symbols) {
        const depth = Number(at(row, "depth"));
        const raw = String(at(row, "name") ?? "");
        const signature = String(at(row, "signature") ?? "");
        const kind = String(at(row, "kind") ?? "");
        parents.length = depth;
        const parent = depth > 0 ? (parents[depth - 1] ?? null) : null;
        const exported = parent ? parent.exported : at(row, "exported") === true;
        const entries = kind === "re-export" && depth === 0 ? listEntries(signature) : null;
        let names = [raw];

        if (raw.startsWith("{") || raw.startsWith("[")) {
            names = bindingNames(raw);
        } else if (!raw || raw === "<anonymous>" || /^export\s+default\b/.test(signature)) {
            names = [signature.startsWith("export default") ? "default" : raw || "<anonymous>"];
        }

        for (const name of entries ? [] : names) {
            const key = parent ? `${parent.key}.${name}` : name;
            units.push({
                key,
                name,
                parent: parent?.key ?? null,
                parentKind: parent?.kind ?? null,
                kind,
                exported,
                print: String(at(row, "hash") ?? ""),
                signature,
                start: Number(at(row, "startLine")),
                end: Number(at(row, "endLine")),
            });
        }

        if (entries) {
            const unit: Unit = {
                key: raw,
                name: raw,
                parent: null,
                parentKind: null,
                kind,
                exported: true,
                print: "",
                signature,
                start: Number(at(row, "startLine")),
                end: Number(at(row, "endLine")),
            };
            lists.push({ unit, entries });
        }

        parents[depth] = {
            key: parent ? `${parent.key}.${names[0]}` : names[0]!,
            kind,
            exported,
        };
    }

    const top = units.filter((u) => !u.parent);

    for (const { unit, entries } of lists) {
        const split = entryUnits(unit, entries, top);
        units.push(...split);

        for (const e of entries) {
            if (!e.from && e.local === e.exported) {
                for (const m of units) {
                    if (m.key.startsWith(`${e.local}.`)) {
                        m.exported = true;
                    }
                }
            }
        }
    }

    return units;
}

export const typescriptAdapter: Adapter = {
    id: "typescript",
    claims: (path) => /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(path) && !path.endsWith(".d.ts"),
    units: skeletonUnits,
    refs: scanRefs,
    resolve: resolveSpec,
    role(path) {
        if (/(^|\/)__mocks__\//.test(path)) {
            return "mock";
        }

        if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)__tests__\//.test(path)) {
            return "test";
        }

        if (/(^|\/)(__fixtures__|fixtures?)\//.test(path)) {
            return "fixture";
        }

        return null;
    },
};

/** One entry per language; a path no adapter claims is judged at file and line grain. */
export const ADAPTERS: Adapter[] = [typescriptAdapter];

export function adapterFor(path: string): Adapter | null {
    return ADAPTERS.find((a) => a.claims(path)) ?? null;
}

export function roleOf(path: string, configRoles: Record<string, string[]>, generated: string[]): Role {
    for (const [role, globs] of Object.entries(configRoles)) {
        if (globs.some((g) => new Bun.Glob(g).match(path))) {
            return role as Role;
        }
    }

    if (LOCK_NAMES.has(basename(path))) {
        return "lock";
    }

    if (generated.some((g) => new Bun.Glob(g).match(path))) {
        return "generated";
    }

    if (basename(path) === "package.json") {
        return "manifest";
    }

    return adapterFor(path)?.role(path) ?? "source";
}

/** The name a module is known by: the file stem without platform suffix, or the folder of an index file. */
export function moduleStem(path: string): string {
    const parts = path.split("/");
    let stem = parts[parts.length - 1]!.replace(/\.[^.]+$/, "").replace(/\.(web|native|ios|android|d)$/, "");

    if (stem === "index" && parts.length > 1) {
        stem = parts[parts.length - 2]!;
    }

    return stem;
}

const VALUE_KINDS = new Set(["const", "let", "var", "field", "property", "enum-member"]);

export type ChangeKind = "gone" | "renamed" | "interface" | "value" | "body";

/**
 * The unit of the other side that `before` is: the same key AND kind (a declaration and the
 * `export { X }` entry that re-exports it share a key). Without one, an exported unit matches only
 * an exported unit of that key.
 */
export function matchUnit(before: Unit, after: Unit[]): Unit | undefined {
    const same = after.filter((u) => u.key === before.key);
    // An exported unit never matches a private one: `export const X` -> `const X` is a removed export.
    const candidates = before.exported ? same.filter((u) => u.exported) : same;

    return candidates.find((u) => u.kind === before.kind) ?? candidates[0];
}

function bracketStack(text: string): string[] {
    const stack: string[] = [];
    const close: Record<string, string> = { ")": "(", "}": "{", "]": "[", ">": "<" };

    for (const ch of text) {
        if (ch === "(" || ch === "{" || ch === "[" || ch === "<") {
            stack.push(ch);
        } else if (close[ch] && stack.at(-1) === close[ch]) {
            stack.pop();
        }
    }

    return stack;
}

const OPTIONAL_MEMBER = /^(?:readonly\s+)?[\w$]+\?\s*:[\s\S]+$/;
const DEFAULTED_PARAM = /^[\w$]+\s*(?::[^=]+)?=[^>][\s\S]*$/;

/**
 * `after` is `before` with optional members added: a trailing optional parameter, or an optional
 * property in a type literal. No caller has to change, so it is a value change, not an interface one.
 */
export function addsOnlyOptional(before: string, after: string): boolean {
    let p = 0;

    while (p < before.length && before[p] === after[p]) {
        p++;
    }

    let s = 0;

    while (s < before.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) {
        s++;
    }

    if (p + s !== before.length || after.length <= before.length) {
        return false;
    }

    const stack = bracketStack(after.slice(0, p));
    const inserted = after.slice(p, after.length - s);
    const members = inserted
        .split(/[,;](?![^(){}[\]<>]*[)}\]>])/)
        .map((m) => m.trim())
        .filter(Boolean);

    const params = stack.at(-1) === "(";

    if (members.length === 0 || !members.every((m) => OPTIONAL_MEMBER.test(m) || (params && DEFAULTED_PARAM.test(m)))) {
        return false;
    }

    if (params) {
        return /^\s*[,]?\s*\)/.test(after.slice(after.length - s));
    }

    return stack.at(-1) === "{";
}

const PROPS_PARAM = /\(\s*\{([^{}]*)\}\s*:\s*([\w$]+)\s*\)/;

function patternNames(pattern: string): string[] {
    return pattern
        .split(",")
        .map((p) =>
            p
                .trim()
                .replace(/^\.\.\./, "")
                .split(/[=:]/)[0]!
                .trim()
        )
        .filter(Boolean);
}

/**
 * A component or function whose destructured props parameter gained names that are optional members
 * of its props type in the same file (`({ a }: Props)` to `({ a, b }: Props)` with `b?:` in Props).
 */
function addsOptionalProps(before: string, after: string, units: Unit[]): boolean {
    const b = PROPS_PARAM.exec(before);
    const a = PROPS_PARAM.exec(after);

    if (!a || !b || a[2] !== b[2] || before.replace(b[0], "") !== after.replace(a[0], "")) {
        return false;
    }

    const had = new Set(patternNames(b[1]!));
    const now = patternNames(a[1]!);

    if ([...had].some((n) => !now.includes(n))) {
        return false;
    }

    const added = now.filter((n) => !had.has(n));
    const type = units.find((u) => u.name === a[2] && !u.parent && (u.kind === "type" || u.kind === "interface"));

    if (added.length === 0 || !type) {
        return false;
    }

    return added.every((n) => {
        const member = units.find((u) => u.parent === type.key && u.name === n);

        return member
            ? /^[\w$]+\?\s*:/.test(member.signature.trim())
            : new RegExp(`(^|[{;,\\s])${n.replace(/\$/g, "\\$")}\\?\\s*:`).test(type.signature);
    });
}

const sigText = (u: Unit): string =>
    u.signature
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^export\s+(default\s+)?/, "")
        .replace(/;$/, "");

/** How a unit of one side changed on the other side; null when its print is equal. */
export function changeKind(before: Unit, after: Unit[]): ChangeKind | null {
    const same = matchUnit(before, after);

    if (!same) {
        const renamed = after.find(
            (u) =>
                u.print === before.print &&
                u.parent === before.parent &&
                u.key !== before.key &&
                (!before.exported || u.exported)
        );

        return renamed ? "renamed" : "gone";
    }

    if (same.print === before.print) {
        return null;
    }

    if (sigText(same) !== sigText(before)) {
        const kind = before.declKind ?? before.kind;
        const functionLike = /=>|\bfunction\b/.test(before.signature);
        const typeMember = before.parentKind === "interface" || before.parentKind === "type";

        if (
            addsOnlyOptional(sigText(before), sigText(same)) ||
            addsOptionalProps(sigText(before), sigText(same), after)
        ) {
            return "value";
        }

        return VALUE_KINDS.has(kind) && !functionLike && !typeMember ? "value" : "interface";
    }

    return "body";
}
