import { spawnSync } from "node:child_process";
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

/** A scanner over the text, no AST: import/export-from, require, import(), jest.mock, jest.requireActual, vi.mock. */
export function scanRefs(text: string): Ref[] {
    const code = stripComments(text);
    const starts = lineStarts(code);
    const refs: Ref[] = [];

    for (const m of code.matchAll(STATIC_REF)) {
        refs.push({
            spec: m[4]!,
            kind: m[1] === "export" ? "export" : "import",
            names: clauseNames(m[2]!),
            line: lineAt(starts, m.index! + m[0].length - 1),
        });
    }

    for (const m of code.matchAll(BARE_IMPORT)) {
        refs.push({ spec: m[2]!, kind: "import", names: [], line: lineAt(starts, m.index!) });
    }

    for (const m of code.matchAll(CALL_REF)) {
        refs.push({ spec: m[3]!, kind: CALL_KIND[m[1]!]!, names: null, line: lineAt(starts, m.index!) });
    }

    return refs;
}

/** Quoted strings on one line: the specs a line names, also when the import clause spans lines. */
export function quotedSpecs(line: string): string[] {
    return [...line.matchAll(/(['"`])([^'"`\s]+)\1/g)].map((m) => m[2]!);
}

function parseJsonc(text: string): unknown {
    try {
        return JSON.parse(stripComments(text).replace(/,(\s*[}\]])/g, "$1"));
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
            compilerOptions?: { paths?: Record<string, string[]>; baseUrl?: string };
        } | null;
        const current: string = file;
        const dir: string = posix.dirname(current) === "." ? "" : posix.dirname(current);

        if (!paths && json?.compilerOptions?.paths) {
            paths = json.compilerOptions.paths;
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

function probe(base: string, files: Map<string, string>): string | null {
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

/** The skeleton of `tools ts skeleton`, one process per chunk of files. */
function skeletonUnits(blobFiles: string[]): Map<string, Unit[]> {
    const result = new Map<string, Unit[]>();
    const byName = new Map(blobFiles.map((f) => [basename(f), f]));
    let chunk: string[] = [];
    let bytes = 0;
    const flush = (): void => {
        if (chunk.length === 0) {
            return;
        }

        const r = spawnSync(
            "tools",
            ["ts", "skeleton", ...chunk, "--include-hash", "--include-names", "--json-compact", "--tests"],
            { encoding: "utf8", maxBuffer: 1 << 30 }
        );
        chunk = [];
        bytes = 0;

        if (r.error || r.status !== 0) {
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
                    result.set(path, unitsFromSymbols(doc.cols, f.symbols));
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

function unitsFromSymbols(cols: string[], symbols: unknown[][]): Unit[] {
    const at = (row: unknown[], col: string): unknown => row[cols.indexOf(col)];
    const units: Unit[] = [];
    const parents: Array<{ key: string; kind: string; exported: boolean }> = [];

    for (const row of symbols) {
        const depth = Number(at(row, "depth"));
        const raw = String(at(row, "name") ?? "");
        const signature = String(at(row, "signature") ?? "");
        parents.length = depth;
        const parent = depth > 0 ? (parents[depth - 1] ?? null) : null;
        const exported = parent ? parent.exported : at(row, "exported") === true;
        let names = [raw];

        if (raw.startsWith("{") || raw.startsWith("[")) {
            names = bindingNames(raw);
        } else if (!raw || raw === "<anonymous>" || /^export\s+default\b/.test(signature)) {
            names = [signature.startsWith("export default") ? "default" : raw || "<anonymous>"];
        }

        for (const name of names) {
            const key = parent ? `${parent.key}.${name}` : name;
            units.push({
                key,
                name,
                parent: parent?.key ?? null,
                parentKind: parent?.kind ?? null,
                kind: String(at(row, "kind") ?? ""),
                exported,
                print: String(at(row, "hash") ?? ""),
                signature,
                start: Number(at(row, "startLine")),
                end: Number(at(row, "endLine")),
            });
        }

        parents[depth] = {
            key: parent ? `${parent.key}.${names[0]}` : names[0]!,
            kind: String(at(row, "kind") ?? ""),
            exported,
        };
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

/** How a unit of one side changed on the other side; null when its print is equal. */
export function changeKind(before: Unit, after: Unit[]): ChangeKind | null {
    const same = after.find((u) => u.key === before.key);

    if (!same) {
        const renamed = after.find((u) => u.print === before.print && u.parent === before.parent);

        return renamed && !after.some((u) => u.key === before.key) ? "renamed" : "gone";
    }

    if (same.print === before.print) {
        return null;
    }

    const sig = (u: Unit): string => u.signature.replace(/\s+/g, " ").trim();

    if (sig(same) !== sig(before)) {
        const functionLike = /=>|\bfunction\b/.test(before.signature);

        const typeMember = before.parentKind === "interface" || before.parentKind === "type";

        return VALUE_KINDS.has(before.kind) && !functionLike && !typeMember ? "value" : "interface";
    }

    return "body";
}
