import { spawnSync } from "node:child_process";

/** Bad input from the caller (unknown ref, no recorded old tip, several merge bases): exit 3. */
export class InputError extends Error {}

export interface GitResult {
    status: number;
    stdout: string;
    stderr: string;
}

/** spawnSync's default is 1 MiB; an overflow kills git and reads as an empty answer. */
const MAX_BUFFER = 1 << 30;
/** A git call that outlives this (a merge driver that never returns) ends the analysis as incomplete. */
const GIT_TIMEOUT_MS = Number(process.env.GT_SEMANTICS_GIT_TIMEOUT_MS) || 300_000;

/** A git call hit its deadline: the answer is unknown, so the analysis is incomplete (exit 5). */
export class IncompleteAnalysis extends Error {}

function spawnFailure(error: Error, what: string): Error {
    if ("code" in error && error.code === "ETIMEDOUT") {
        return new IncompleteAnalysis(`${what} timed out after ${GIT_TIMEOUT_MS / 1000} s: analysis incomplete`);
    }

    return error;
}

export function git(
    cwd: string,
    args: string[],
    opts: { input?: string; env?: Record<string, string> } = {}
): GitResult {
    const r = spawnSync("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], {
        encoding: "utf8",
        maxBuffer: MAX_BUFFER,
        input: opts.input,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
    });

    if (r.error) {
        throw spawnFailure(r.error, `git ${args.join(" ")}`);
    }

    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function must(cwd: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): string {
    const r = git(cwd, args, opts);

    if (r.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
    }

    return r.stdout;
}

/** A ref or OID that must exist; an unknown one is bad input (exit 3). */
export function revParse(cwd: string, ref: string, type: "commit" | "tree" = "commit"): string {
    const r = git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{${type}}`]);

    if (r.status !== 0 || !r.stdout.trim()) {
        throw new InputError(`${ref} does not resolve to a ${type}`);
    }

    return r.stdout.trim();
}

export function mergeBase(cwd: string, a: string, b: string): string {
    const r = git(cwd, ["merge-base", "--all", a, b]);
    const bases = r.stdout.split("\n").filter(Boolean);

    if (bases.length === 0) {
        throw new InputError(`${a} and ${b} have no merge base`);
    }

    if (bases.length > 1) {
        throw new InputError(`${a} and ${b} have ${bases.length} merge bases; pass --fork <O>`);
    }

    return bases[0]!;
}

/** path -> "<mode> <sha>" of every entry of a tree, recursive. Two entries are equal when the strings are. */
export type TreeMap = Map<string, string>;

export function lsTree(cwd: string, treeish: string): TreeMap {
    const out = must(cwd, ["ls-tree", "-r", "-z", "--full-tree", treeish]);
    const map: TreeMap = new Map();

    for (const record of out.split("\0")) {
        if (!record) {
            continue;
        }

        const tab = record.indexOf("\t");
        const [mode, , sha] = record.slice(0, tab).split(" ");
        map.set(record.slice(tab + 1), `${mode} ${sha}`);
    }

    return map;
}

export function shaOf(entry: string | undefined): string | null {
    if (!entry) {
        return null;
    }

    return entry.slice(entry.indexOf(" ") + 1);
}

export function isBlobEntry(entry: string | undefined): boolean {
    return !!entry && !entry.startsWith("160000");
}

export type ConflictType = "content" | "modify/delete" | "delete/modify" | "add/add" | "other";

export interface MergeTreeResult {
    tree: string;
    conflicts: Map<string, ConflictType>;
}

/** The mechanical merge M: `git merge-tree --write-tree -z --merge-base=O B T`. Writes objects only. */
export function mergeTree(cwd: string, O: string, B: string, T: string): MergeTreeResult {
    const r = git(cwd, ["merge-tree", "--write-tree", "-z", `--merge-base=${O}`, B, T]);

    if (r.status !== 0 && r.status !== 1) {
        throw new Error(`git merge-tree failed: ${r.stderr.trim()}`);
    }

    const parts = r.stdout.split("\0");
    const stages = new Map<string, Set<number>>();

    for (let i = 1; i < parts.length; i++) {
        const m = /^\d{6} [0-9a-f]{40,64} ([123])\t(.*)$/s.exec(parts[i]!);

        if (!m) {
            break;
        }

        const set = stages.get(m[2]!) ?? new Set<number>();
        set.add(Number(m[1]));
        stages.set(m[2]!, set);
    }

    const conflicts = new Map<string, ConflictType>();

    for (const [path, s] of stages) {
        conflicts.set(path, conflictType(s));
    }

    return { tree: parts[0]!.trim(), conflicts };
}

function conflictType(s: Set<number>): ConflictType {
    if (s.has(1) && s.has(2) && s.has(3)) {
        return "content";
    }

    if (s.has(1) && s.has(2)) {
        return "modify/delete";
    }

    if (s.has(1) && s.has(3)) {
        return "delete/modify";
    }

    if (s.has(2) && s.has(3)) {
        return "add/add";
    }

    return "other";
}

/** Every blob text read once per run through one `git cat-file --batch` per load. */
export class Blobs {
    private cache = new Map<string, string>();
    /** Objects `cat-file` reported missing: not an empty blob, never cached as one. */
    private missing = new Set<string>();

    constructor(private cwd: string) {}

    load(shas: Iterable<string | null>): void {
        const want = [
            ...new Set([...shas].filter((s): s is string => !!s && !this.cache.has(s) && !this.missing.has(s))),
        ];

        if (want.length === 0) {
            return;
        }

        const r = spawnSync("git", ["-C", this.cwd, "cat-file", "--batch"], {
            input: `${want.join("\n")}\n`,
            maxBuffer: MAX_BUFFER,
            timeout: GIT_TIMEOUT_MS,
            killSignal: "SIGKILL",
        });

        if (r.error) {
            throw spawnFailure(r.error, "git cat-file --batch");
        }

        const buf = r.stdout as Buffer;
        let at = 0;

        while (at < buf.length) {
            const nl = buf.indexOf(10, at);
            const header = buf.subarray(at, nl).toString("utf8").split(" ");
            at = nl + 1;

            if (header[1] === "missing" || header.length < 3) {
                this.missing.add(header[0]!);
                continue;
            }

            const size = Number(header[2]);
            this.cache.set(header[0]!, buf.subarray(at, at + size).toString("utf8"));
            at += size + 1;
        }
    }

    text(sha: string | null): string | null {
        if (!sha) {
            return null;
        }

        if (!this.cache.has(sha) && !this.missing.has(sha)) {
            this.load([sha]);
        }

        return this.cache.get(sha) ?? null;
    }
}

export interface CommitRef {
    commit: string;
    subject: string;
}

/**
 * One `git log -z --name-only` as commit records: raw paths (a tab or newline in a name stays as it is, so it matches
 * `ls-tree -z`). Git prints `\x01<header>\0` then `\n<path>\0<path>\0...\0` for each commit.
 */
function logPaths(cwd: string, range: string): Array<{ header: string; paths: string[] }> {
    const out = must(cwd, ["log", "-z", "--no-renames", "--name-only", "--format=%x01%h%x09%s", range]);
    const records: Array<{ header: string; paths: string[] }> = [];
    let current: { header: string; paths: string[] } | null = null;
    let first = false;

    for (const token of out.split("\0")) {
        if (token.startsWith("\x01")) {
            current = { header: token.slice(1), paths: [] };
            records.push(current);
            first = true;
            continue;
        }

        const path = first && token.startsWith("\n") ? token.slice(1) : token;
        first = false;

        if (path && current) {
            current.paths.push(path);
        }
    }

    return records;
}

/** path -> the newest commit of `range` that touched it. */
export function lastTouch(cwd: string, range: string): Map<string, CommitRef> {
    const map = new Map<string, CommitRef>();

    for (const { header, paths } of logPaths(cwd, range)) {
        const [commit, ...subject] = header.split("\t");
        const ref = { commit: commit!, subject: subject.join("\t") };

        for (const p of paths) {
            if (!map.has(p)) {
                map.set(p, ref);
            }
        }
    }

    return map;
}

export function pathsTouched(cwd: string, range: string): Set<string> {
    return new Set(logPaths(cwd, range).flatMap((r) => r.paths));
}

export function commonDir(cwd: string): string {
    return must(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
}

/** Lines as a multiset, trimmed; lines of three characters or fewer (braces, `);`) are not counted. */
export function lineCounts(text: string | null): Map<string, number> {
    const counts = new Map<string, number>();

    for (const raw of (text ?? "").split("\n")) {
        const line = raw.trim();

        if (line.length > 3) {
            counts.set(line, (counts.get(line) ?? 0) + 1);
        }
    }

    return counts;
}
