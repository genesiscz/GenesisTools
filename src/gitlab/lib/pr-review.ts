/**
 * The reviewer's side of an MR: every fact a review of someone else's merge request needs, so the
 * reviewer reads code instead of assembling context. The MR, its diff with new-side (and old-side)
 * line numbers, the threads that already exist, my pending drafts, the other open MRs that break or
 * conflict when this one lands, and the configured gates. Read-only on GitLab. Read-only on git
 * too, except the `git` impact source, which fetches the open MR heads and their target branches
 * into `refs/remotes/origin/*`.
 *
 * `fetch-review` is the other direction (threads someone left on MY MR).
 */

import { existsSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { type ProjectApi, projectBase, restGet, restGetPaginated } from "@app/gitlab/lib/client";
import { type GateRunner, IMPACT_SOURCES, type ImpactSource, type ReviewGate } from "@app/gitlab/lib/config";
import { gitResult } from "@app/gitlab/lib/git";
import { errorMessage, HttpError } from "@app/gitlab/lib/http";
import { pool } from "@app/gitlab/lib/pool";
import {
    type DiscussionSummary,
    type DraftSummary,
    fetchDiscussions,
    fetchDrafts,
} from "@app/gitlab/lib/review-drafts";
import { collectTestCases, revisionReader, type TestCasesFacts } from "@app/gitlab/lib/test-cases";
import { parseWorktreeList } from "@genesiscz/utils/git/porcelain";
import { logger } from "@genesiscz/utils/logger";

export type FileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffLine {
    kind: "+" | "-" | " ";
    /** Old-side number; null on an added line. */
    oldLine: number | null;
    /** New-side number; null on a removed line. Only `+` and context lines can anchor a new-side draft. */
    newLine: number | null;
    text: string;
}

export interface DiffHunk {
    header: string;
    oldStart: number;
    newStart: number;
    lines: DiffLine[];
}

export interface DiffFile {
    /** `F12`, from the MR's id map. */
    ref?: string;
    path: string;
    oldPath: string;
    status: FileStatus;
    binary: boolean;
    additions: number;
    deletions: number;
    hunks: DiffHunk[];
    /** GitLab collapsed the diff (too large); the hunks are missing, not empty. */
    truncated: boolean;
}

export interface AddedImport {
    path: string;
    newLine: number | null;
    specifier: string;
    text: string;
}

export interface ImpactEntry {
    /** `M02`, from the MR's id map. */
    ref?: string;
    iid: number;
    author: string;
    title: string;
    webUrl: string;
    /** Lines the other MR adds that import a module this MR deletes or renames. */
    imports: AddedImport[];
    /** Files both MRs change. */
    sharedFiles: string[];
}

export interface PrReviewGate {
    label: string;
    /** The configured command with `{files}` and `{tests}` filled in. */
    command: string;
    /** The changed files the gate applies to (all changed files when the gate has no `when`). */
    files: string[];
    /** The test files `{tests}` stands for. */
    tests: string[];
    /** Set when the gate cannot run as configured (a `{tests}` gate with no test file); the command is then not listed. */
    note: string | null;
}

export const NO_TESTS_NOTE =
    "No test file sits next to a changed file. Pick the test paths by hand, or state that none apply.";

/** The note of a `{tests}` gate whose `exclude` removed every test file of the MR. */
export function excludedTestsNote(exclude: string, count: number): string {
    return `This gate's exclude (\`${exclude}\`) leaves out the ${count} test file(s) of this MR; another gate may run them. Nothing to run here.`;
}

export interface PrReviewFacts {
    provider: "gitlab";
    /** `https://gitlab.example.com` */
    host: string;
    /** `group/app`, from the MR's web URL even when the project was given as a numeric id. */
    project: string;
    iid: number;
    title: string;
    author: string;
    /** The token's owner: threads they started are `Y`, everyone else's `T`. */
    me?: string;
    webUrl: string;
    sourceBranch: string;
    targetBranch: string;
    baseSha: string;
    startSha: string;
    headSha: string;
    /** Local checkout used for file links and the git diff; null when none was found. */
    repoPath: string | null;
    /** The worktree whose branch is the MR source branch; file links prefer it. */
    worktree: string | null;
    worktreeHead: string | null;
    /** `git` when both shas were in the local repository (with `contextLines`), else the GitLab diffs API. */
    diffSource: "git" | "api";
    files: DiffFile[];
    discussions: DiscussionSummary[];
    drafts: DraftSummary[];
    removedModules: string[];
    /** null = not scanned (`--no-impact` or the scan failed; see warnings). */
    impact: ImpactEntry[] | null;
    impactScanned: number;
    gates: PrReviewGate[];
    gateRunner: GateRunner;
    /** Advice when no worktree has the MR branch; null means the built-in `git worktree add` line. */
    worktreeHint?: string | null;
    /** Changed test files plus the test next to each changed source file (found only with a checkout). */
    testPaths: string[];
    /** The `it` and `test` titles of `testPaths`; null without a worktree at the MR head, absent in facts saved before this field. */
    testCases?: TestCasesFacts | null;
    /** Partial failures: the facts are real, a part is missing. */
    warnings: string[];
}

const log = logger.child({ component: "gitlab/pr-review" });

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
const MODULE_EXTENSION = /\.(tsx?|jsx?|mts|cts|mjs|cjs)$/;

function newFile(path: string, oldPath: string): DiffFile {
    return {
        path,
        oldPath,
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
        truncated: false,
    };
}

function readFileHeader(file: DiffFile, raw: string): void {
    if (raw.startsWith("new file mode")) {
        file.status = "added";
    } else if (raw.startsWith("deleted file mode")) {
        file.status = "deleted";
    } else if (raw.startsWith("rename from ")) {
        file.oldPath = raw.slice("rename from ".length);
        file.status = "renamed";
    } else if (raw.startsWith("rename to ")) {
        file.path = raw.slice("rename to ".length);
        file.status = "renamed";
    } else if (raw.startsWith("--- a/")) {
        file.oldPath = raw.slice(6);
    } else if (raw.startsWith("+++ b/")) {
        file.path = raw.slice(6);
    } else if (raw.startsWith("Binary files ") || raw === "GIT binary patch") {
        file.binary = true;
    }
}

/**
 * `git diff` output as files and hunks. Every line carries its old- and new-side number; a
 * `\ No newline at end of file` marker is not a line.
 */
export function parseUnifiedDiff(text: string): DiffFile[] {
    const files: DiffFile[] = [];
    let file: DiffFile | null = null;
    let hunk: DiffHunk | null = null;
    let oldLine = 0;
    let newLine = 0;

    for (const raw of text.split("\n")) {
        if (raw.startsWith("diff --git ")) {
            const paths = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
            file = newFile(paths?.[2] ?? "", paths?.[1] ?? "");
            files.push(file);
            hunk = null;
            continue;
        }

        if (!file) {
            continue;
        }

        const header = HUNK_HEADER.exec(raw);

        if (header) {
            oldLine = Number(header[1]);
            newLine = Number(header[2]);
            hunk = { header: (header[3] ?? "").trim(), oldStart: oldLine, newStart: newLine, lines: [] };
            file.hunks.push(hunk);
            continue;
        }

        if (!hunk) {
            readFileHeader(file, raw);
            continue;
        }

        if (raw.startsWith("+")) {
            hunk.lines.push({ kind: "+", oldLine: null, newLine, text: raw.slice(1) });
            newLine++;
            file.additions++;
        } else if (raw.startsWith("-")) {
            hunk.lines.push({ kind: "-", oldLine, newLine: null, text: raw.slice(1) });
            oldLine++;
            file.deletions++;
        } else if (raw.startsWith(" ")) {
            hunk.lines.push({ kind: " ", oldLine, newLine, text: raw.slice(1) });
            oldLine++;
            newLine++;
        }
    }

    return files;
}

/** One entry of GitLab's `merge_requests/:iid/diffs` (or `changes`). */
export interface ApiDiff {
    old_path: string;
    new_path: string;
    new_file?: boolean;
    renamed_file?: boolean;
    deleted_file?: boolean;
    diff?: string;
    too_large?: boolean;
    collapsed?: boolean;
}

/** GitLab diff entries through the same parser, with paths and status from the entry's own fields. */
export function parseApiDiffs(entries: ApiDiff[]): DiffFile[] {
    return entries.map((entry) => {
        const body = entry.diff ?? "";
        const [parsed] = parseUnifiedDiff(`diff --git a/x b/x\n${body}`);
        const file = parsed ?? newFile(entry.new_path, entry.old_path);
        file.path = entry.new_path;
        file.oldPath = entry.old_path;
        file.status = entry.new_file
            ? "added"
            : entry.deleted_file
              ? "deleted"
              : entry.renamed_file
                ? "renamed"
                : "modified";
        file.truncated = Boolean(entry.too_large || (entry.collapsed && body === ""));
        file.binary = file.binary || (!file.truncated && body === "" && file.status !== "renamed");

        return file;
    });
}

/** The import strings that name a file: the path without its extension, and the folder for an `index` file. */
export function moduleSpecifiers(path: string): string[] {
    if (!MODULE_EXTENSION.test(path) || path.endsWith(".d.ts")) {
        return [];
    }

    const withoutExtension = path.replace(MODULE_EXTENSION, "");

    return posix.basename(withoutExtension) === "index"
        ? [withoutExtension, posix.dirname(withoutExtension)]
        : [withoutExtension];
}

/** Modules this MR deletes or renames away: an import of one in another MR breaks once this lands. */
export function removedModules(files: DiffFile[]): string[] {
    const gone = files.filter((file) => file.status === "deleted" || file.status === "renamed");

    return [...new Set(gone.flatMap((file) => moduleSpecifiers(file.oldPath)))].sort();
}

/** An import, a re-export, or a test runner's module call: `jest.mock("x")` of a deleted module fails too. */
const IMPORT_HINT =
    /\b(import|from|require|export)\b|\b(?:jest|vi)\.(?:mock|doMock|unmock|requireActual|requireMock|importActual|importMock)\(/;
const QUOTED = /(['"`])([^'"`\n]+)\1/g;

/**
 * The module paths an import string can mean: a relative one resolved against the importing
 * file, a root-relative one as written, and an aliased one (`@/lib/x`, `~/lib/x`) without its alias.
 */
function importCandidates(importer: string, specifier: string): { exact: string[]; suffix: string[] } {
    if (specifier.startsWith(".")) {
        return { exact: [posix.normalize(posix.join(posix.dirname(importer), specifier))], suffix: [] };
    }

    const unaliased = /^[@~][^/]*\/(.+)$/.exec(specifier)?.[1];

    return { exact: [specifier], suffix: unaliased ? [unaliased] : [] };
}

/** Added lines that import one of `specifiers`, by relative path, root-relative path or alias. */
export function findAddedImports(files: DiffFile[], specifiers: string[]): AddedImport[] {
    const wanted = new Set(specifiers);
    const hits: AddedImport[] = [];

    if (wanted.size === 0) {
        return hits;
    }

    for (const file of files) {
        for (const hunk of file.hunks) {
            for (const line of hunk.lines) {
                if (line.kind !== "+" || !IMPORT_HINT.test(line.text)) {
                    continue;
                }

                for (const match of line.text.matchAll(QUOTED)) {
                    const { exact, suffix } = importCandidates(file.path, match[2]);
                    const specifier =
                        exact.find((candidate) => wanted.has(candidate)) ??
                        specifiers.find((known) => suffix.some((candidate) => known.endsWith(`/${candidate}`)));

                    if (specifier) {
                        hits.push({ path: file.path, newLine: line.newLine, specifier, text: line.text.trim() });
                        break;
                    }
                }
            }
        }
    }

    return hits;
}

/** How another open MR collides with this one; null when it does not. */
export function impactOf({
    other,
    otherFiles,
    specifiers,
    changedPaths,
}: {
    other: RawMergeRequest;
    otherFiles: DiffFile[];
    specifiers: string[];
    changedPaths: Set<string>;
}): ImpactEntry | null {
    const imports = findAddedImports(otherFiles, specifiers);
    const sharedFiles = otherFiles.map((file) => file.path).filter((path) => changedPaths.has(path));

    if (imports.length === 0 && sharedFiles.length === 0) {
        return null;
    }

    return {
        iid: other.iid,
        author: other.author?.username ?? "unknown",
        title: other.title,
        webUrl: other.web_url,
        imports,
        sharedFiles,
    };
}

const TEST_FILE = /\.(?:test|spec)\.(tsx?|jsx?|mts|cts|mjs|cjs)$/;

/** Changed test files, plus the test that sits next to each changed source file. */
export function testCandidates(files: DiffFile[], exists: (path: string) => boolean): string[] {
    const found = new Set<string>();

    for (const file of files) {
        if (file.status === "deleted") {
            continue;
        }

        if (TEST_FILE.test(file.path)) {
            found.add(file.path);
            continue;
        }

        if (!MODULE_EXTENSION.test(file.path) || file.path.endsWith(".d.ts")) {
            continue;
        }

        const stem = file.path.replace(MODULE_EXTENSION, "");

        for (const suffix of [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx", ".test.js", ".spec.js"]) {
            if (exists(`${stem}${suffix}`)) {
                found.add(`${stem}${suffix}`);
            }
        }
    }

    return [...found].sort();
}

/**
 * Configured gates that apply to this diff; a gate with `when` appears only when a changed file
 * matches it. `exists` answers whether a repository path is a file in the checkout, for `{tests}`.
 */
export function selectGates(
    gates: ReviewGate[],
    files: DiffFile[],
    exists: (path: string) => boolean = () => false
): PrReviewGate[] {
    const changed = files.filter((file) => file.status !== "deleted").map((file) => file.path);
    const allTests = testCandidates(files, exists);
    const selected: PrReviewGate[] = [];

    for (const gate of gates) {
        const exclude = gate.exclude ? new Bun.Glob(gate.exclude) : null;
        const kept = (path: string): boolean => !exclude?.match(path);
        const when = gate.when ? new Bun.Glob(gate.when) : null;
        const candidates = changed.filter(kept);
        const matching = when ? candidates.filter((path) => when.match(path)) : candidates;

        if (when && matching.length === 0) {
            continue;
        }

        const usesTests = gate.command.includes("{tests}");
        const tests = usesTests ? allTests.filter((path) => kept(path) && (!when || when.match(path))) : [];
        const excludedTests = usesTests && gate.exclude ? allTests.filter((path) => !kept(path)).length : 0;

        selected.push({
            label: gate.label,
            command: gate.command
                .replaceAll("{files}", matching.map(shellQuote).join(" "))
                .replaceAll("{tests}", tests.map(shellQuote).join(" ")),
            files: matching,
            tests,
            note:
                usesTests && tests.length === 0
                    ? excludedTests > 0 && gate.exclude
                        ? excludedTestsNote(gate.exclude, excludedTests)
                        : NO_TESTS_NOTE
                    : null,
        });
    }

    return selected;
}

function shellQuote(value: string): string {
    return /^[\w./@:+=-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

// ─── GitLab reads ──────────────────────────────────────────────────────────────

export interface RawMergeRequest {
    iid: number;
    title: string;
    web_url: string;
    source_branch: string;
    target_branch: string;
    sha: string;
    author?: { username?: string };
    diff_refs?: { base_sha?: string; start_sha?: string; head_sha?: string } | null;
}

const mrPath = (api: ProjectApi, iid: number): string => `${projectBase(api)}/merge_requests/${iid}`;

/** The MR's diff: `diffs` (GitLab 15.7+), falling back to `changes` on an older instance. */
export async function fetchMrDiffs(api: ProjectApi, iid: number): Promise<DiffFile[]> {
    try {
        return parseApiDiffs(await restGetPaginated<ApiDiff>(api, `${mrPath(api, iid)}/diffs`));
    } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) {
            throw error;
        }

        log.debug({ iid }, "diffs endpoint missing; using changes");
        const changed = await restGet<{ changes?: ApiDiff[] }>(api, `${mrPath(api, iid)}/changes`);

        return parseApiDiffs(changed.changes ?? []);
    }
}

/** `group/app` from `https://host/group/app/-/merge_requests/9`; the given project when the URL does not parse. */
export function projectPathOf(webUrl: string, fallback: string): string {
    try {
        const match = /^\/(.+?)\/(?:-\/)?merge_requests\/\d+/.exec(new URL(webUrl).pathname);

        return match?.[1] ?? fallback;
    } catch (error) {
        log.debug({ error, webUrl }, "MR web URL did not parse");

        return fallback;
    }
}

// ─── local git (read-only) ─────────────────────────────────────────────────────

function gitRaw(cwd: string, args: string[]): { stdout: string; ok: boolean; stderr: string } {
    try {
        const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });

        return { stdout: result.stdout.toString(), ok: result.exitCode === 0, stderr: result.stderr.toString() };
    } catch (error) {
        log.debug({ error, cwd, args }, "git spawn failed");

        return { stdout: "", ok: false, stderr: String(error) };
    }
}

function hasCommit(cwd: string, sha: string): boolean {
    return gitResult(cwd, ["cat-file", "-e", `${sha}^{commit}`]).exitCode === 0;
}

/**
 * The worktree whose checked-out branch is exactly `branch`. A substring test matched `feat/x`
 * inside `feat/x-2`, so the shared parser reads the list and the branch name is compared whole.
 */
export function findWorktree(repoPath: string, branch: string): string | null {
    const listed = gitResult(repoPath, ["worktree", "list", "--porcelain"]).stdout;

    return parseWorktreeList(listed).find((entry) => entry.branch === branch)?.path ?? null;
}

function localDiff({
    repoPath,
    baseSha,
    headSha,
    contextLines,
}: {
    repoPath: string;
    baseSha: string;
    headSha: string;
    contextLines: number;
}): DiffFile[] | null {
    if (!hasCommit(repoPath, baseSha) || !hasCommit(repoPath, headSha)) {
        log.debug({ repoPath, baseSha, headSha }, "shas not in the local repository; using the API diff");
        return null;
    }

    const diff = gitRaw(repoPath, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--find-renames",
        `-U${contextLines}`,
        baseSha,
        headSha,
    ]);

    if (!diff.ok) {
        log.debug({ repoPath, stderr: diff.stderr }, "git diff failed; using the API diff");
        return null;
    }

    return parseUnifiedDiff(diff.stdout);
}

const FETCH_CHUNK = 40;
const FETCH_TIMEOUT_MS = 120_000;

/** A ref on `origin` and the name under `refs/remotes/origin/` it is fetched into. */
export interface FetchRef {
    remote: string;
    local: string;
}

export function branchRef(branch: string): FetchRef {
    return { remote: `refs/heads/${branch}`, local: branch };
}

/**
 * An MR's head as the target project publishes it. GitLab keeps `refs/merge-requests/<iid>/head`
 * on the target project for every MR, one from a fork included, so this is the MR's own code even
 * when its source branch lives in another project or shares its name with a branch here.
 */
export function mrHeadRef(iid: number): FetchRef {
    return { remote: `refs/merge-requests/${iid}/head`, local: `merge-requests/${iid}` };
}

type FetchOutcome = "ok" | "failed" | "timeout";

function gitFetch(repoPath: string, refspecs: string[], timeoutMs: number): FetchOutcome {
    try {
        const result = Bun.spawnSync(["git", "fetch", "origin", "--quiet", ...refspecs], {
            cwd: repoPath,
            stdout: "pipe",
            stderr: "pipe",
            timeout: timeoutMs,
        });

        if (result.exitedDueToTimeout) {
            log.warn({ repoPath, refs: refspecs.length, timeoutMs }, "git fetch timed out");
            return "timeout";
        }

        return result.exitCode === 0 ? "ok" : "failed";
    } catch (error) {
        log.debug({ error, repoPath }, "git fetch spawn failed");
        return "failed";
    }
}

/**
 * `git fetch origin` of these refs, in chunks; returns the `local` names that failed. Every fetch
 * has a deadline, so a stalled remote or credential helper fails its refs instead of hanging the
 * review, and a chunk that timed out is not retried ref by ref.
 */
export function fetchRefs(
    repoPath: string,
    refs: FetchRef[],
    timeoutMs = FETCH_TIMEOUT_MS
): { failed: string[]; timedOut: boolean } {
    const refspec = (ref: FetchRef): string => `+${ref.remote}:refs/remotes/origin/${ref.local}`;
    const failed: string[] = [];
    let timedOut = false;

    for (let i = 0; i < refs.length; i += FETCH_CHUNK) {
        const chunk = refs.slice(i, i + FETCH_CHUNK);
        const outcome = timedOut ? "timeout" : gitFetch(repoPath, chunk.map(refspec), timeoutMs);

        if (outcome === "ok") {
            continue;
        }

        if (outcome === "timeout") {
            timedOut = true;
            failed.push(...chunk.map((ref) => ref.local));
            continue;
        }

        for (const ref of chunk) {
            const single = timedOut ? "timeout" : gitFetch(repoPath, [refspec(ref)], timeoutMs);

            if (single === "timeout") {
                timedOut = true;
            }

            if (single !== "ok") {
                failed.push(ref.local);
            }
        }
    }

    return { failed, timedOut };
}

function fetchFailureNote(timedOut: boolean, timeoutMs = FETCH_TIMEOUT_MS): string {
    return timedOut ? ` (a fetch timed out after ${timeoutMs / 1000} s)` : "";
}

/** The diff an MR branch adds over its target, from the fetched remote refs, without context lines. */
export function branchDiff(repoPath: string, target: string, source: string): DiffFile[] | null {
    const diff = gitRaw(repoPath, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--find-renames",
        "-U0",
        `origin/${target}...origin/${source}`,
    ]);

    return diff.ok ? parseUnifiedDiff(diff.stdout) : null;
}

// ─── collect ───────────────────────────────────────────────────────────────────

export { IMPACT_SOURCES, type ImpactSource };

export interface CollectOptions {
    api: ProjectApi;
    iid: number;
    /** Local checkout for file links and the git diff; null reads everything from the API. */
    repoPath: string | null;
    /** Use this directory as the MR worktree even when its HEAD is on another branch. */
    worktree?: string | null;
    /** Where the impact scan reads other MRs' diffs; `git` needs a checkout. Default `api`. */
    impactSource?: ImpactSource;
    /** Unchanged lines around each hunk when the diff comes from local git. */
    contextLines?: number;
    /** Scan other open MRs for imports of removed modules and shared files. */
    impact?: boolean;
    /** At most this many other open MRs get their diff read, the most recently updated first. */
    impactLimit?: number;
    gates?: ReviewGate[];
    gateRunner?: GateRunner;
    /** The config's `review.worktreeHint`, carried into the facts for the report. */
    worktreeHint?: string | null;
    concurrency?: number;
    onProgress?: (message: string) => void;
}

/** One diff request (or more) per other open MR: a busy project must not turn one review into hundreds. */
export const DEFAULT_IMPACT_LIMIT = 50;

async function scanOpenMrs({
    api,
    self,
    files,
    concurrency,
    limit,
    warnings,
}: {
    api: ProjectApi;
    self: RawMergeRequest;
    files: DiffFile[];
    concurrency: number;
    limit: number;
    warnings: string[];
}): Promise<{ entries: ImpactEntry[]; scanned: number }> {
    if (files.length === 0) {
        // No changed path to share and no module removed: no other MR can collide with this one.
        return { entries: [], scanned: 0 };
    }

    const open = await restGetPaginated<RawMergeRequest>(
        api,
        `${projectBase(api)}/merge_requests?state=opened&order_by=updated_at&sort=desc`
    );
    const candidates = open.filter((mr) => mr.iid !== self.iid && mr.source_branch !== self.target_branch);
    const others = candidates.slice(0, limit);
    const specifiers = removedModules(files);
    const changedPaths = new Set(files.map((file) => file.path));
    let scanned = 0;

    if (candidates.length > others.length) {
        warnings.push(
            `impact: partial, read the ${others.length} most recently updated of ${candidates.length} other open MRs (--impact-limit raises it)`
        );
    }

    const results = await pool(others, concurrency, async (other) => {
        try {
            const otherFiles = await fetchMrDiffs(api, other.iid);
            const collapsed = otherFiles.filter((file) => file.truncated).map((file) => file.path);
            scanned++;

            if (collapsed.length > 0) {
                const files = collapsed.length === 1 ? "file" : "files";
                warnings.push(
                    `impact: !${other.iid} has ${collapsed.length} ${files} GitLab collapsed (${collapsed.slice(0, 3).join(", ")}${collapsed.length > 3 ? ", …" : ""}); an import there is not seen (--impact-source git reads it)`
                );
            }

            return impactOf({ other, otherFiles, specifiers, changedPaths });
        } catch (error) {
            warnings.push(`impact: !${other.iid} diff unreadable (${errorMessage(error)})`);
            return null;
        }
    });

    const entries = results.filter((entry): entry is ImpactEntry => entry !== null);
    entries.sort(
        (a, b) => b.imports.length - a.imports.length || b.sharedFiles.length - a.sharedFiles.length || b.iid - a.iid
    );
    log.debug({ open: open.length, scanned, affected: entries.length }, "open MRs scanned");

    return { entries, scanned };
}

/**
 * The git impact source: every other open MR's branches fetched, then a local `-U0` diff each. No
 * cap and no collapsed diffs, at the cost of a `git fetch` of every open branch.
 */
async function scanOpenMrsGit({
    api,
    repoPath,
    self,
    files,
    warnings,
}: {
    api: ProjectApi;
    repoPath: string;
    self: RawMergeRequest;
    files: DiffFile[];
    warnings: string[];
}): Promise<{ entries: ImpactEntry[]; scanned: number }> {
    if (files.length === 0) {
        return { entries: [], scanned: 0 };
    }

    const open = await restGetPaginated<RawMergeRequest>(api, `${projectBase(api)}/merge_requests?state=opened`);
    const others = open.filter((mr) => mr.iid !== self.iid && mr.source_branch !== self.target_branch);
    const wanted = new Map<string, FetchRef>();

    for (const ref of others.flatMap((mr) => [mrHeadRef(mr.iid), branchRef(mr.target_branch)])) {
        wanted.set(ref.local, ref);
    }

    const fetched = fetchRefs(repoPath, [...wanted.values()]);
    const failed = new Set(fetched.failed);
    const specifiers = removedModules(files);
    const changedPaths = new Set(files.map((file) => file.path));
    const entries: ImpactEntry[] = [];
    let scanned = 0;

    if (failed.size > 0) {
        warnings.push(
            `impact: could not fetch ${failed.size} ref(s)${fetchFailureNote(fetched.timedOut)}, their MRs are skipped: ${[...failed].slice(0, 5).join(", ")}`
        );
    }

    for (const other of others) {
        const head = mrHeadRef(other.iid).local;

        if (failed.has(head) || failed.has(other.target_branch)) {
            continue;
        }

        const otherFiles = branchDiff(repoPath, other.target_branch, head);

        if (!otherFiles) {
            warnings.push(`impact: !${other.iid} git diff failed, skipped`);
            continue;
        }

        scanned++;
        const entry = impactOf({ other, otherFiles, specifiers, changedPaths });

        if (entry) {
            entries.push(entry);
        }
    }

    entries.sort(
        (a, b) => b.imports.length - a.imports.length || b.sharedFiles.length - a.sharedFiles.length || b.iid - a.iid
    );
    log.debug({ open: open.length, scanned, affected: entries.length }, "open MRs scanned with git");

    return { entries, scanned };
}

/**
 * Everything a reviewer needs for one MR. Only GETs on GitLab; git is read (`diff`, `cat-file`,
 * `worktree list`), and fetched only by the `git` impact source.
 */
export async function collectPrReviewFacts(options: CollectOptions): Promise<PrReviewFacts> {
    const { api, iid } = options;
    const progress = options.onProgress ?? (() => undefined);
    const warnings: string[] = [];
    const mr = await restGet<RawMergeRequest>(api, mrPath(api, iid));
    const baseSha = mr.diff_refs?.base_sha ?? "";
    const headSha = mr.diff_refs?.head_sha ?? mr.sha;
    progress(`!${iid} ${mr.title} (${mr.source_branch} → ${mr.target_branch}, head ${headSha.slice(0, 10)})`);

    const pinned = options.worktree && existsSync(options.worktree) ? resolve(options.worktree) : null;
    const given = options.repoPath && existsSync(options.repoPath) ? resolve(options.repoPath) : null;
    const repoPath = given ?? (pinned ? checkoutOf(pinned) : null);
    const worktree = pinned ?? (repoPath ? findWorktree(repoPath, mr.source_branch) : null);
    const worktreeHead = worktree ? gitResult(worktree, ["rev-parse", "HEAD"]).stdout || null : null;
    const impactSource = options.impactSource ?? "api";

    if (repoPath && impactSource === "git" && options.impact !== false) {
        const fetched = fetchRefs(repoPath, [mrHeadRef(mr.iid), branchRef(mr.target_branch)]);

        if (fetched.failed.length > 0) {
            warnings.push(
                `git fetch failed for ${fetched.failed.join(", ")}${fetchFailureNote(fetched.timedOut)}; using the refs already on disk`
            );
        }
    }

    if (repoPath && !worktree) {
        warnings.push(
            `no worktree has ${mr.source_branch} checked out; file links point at ${repoPath}, which is not the MR code`
        );
    } else if (worktree && worktreeHead !== headSha) {
        warnings.push(
            `worktree ${worktree} is at ${worktreeHead?.slice(0, 10)}, the MR head is ${headSha.slice(0, 10)}`
        );
    }

    const git =
        repoPath && baseSha ? localDiff({ repoPath, baseSha, headSha, contextLines: options.contextLines ?? 8 }) : null;
    const [files, discussions, drafts] = await Promise.all([
        git ? Promise.resolve(git) : fetchMrDiffs(api, iid),
        fetchDiscussions(api, String(iid)),
        fetchDrafts(api, String(iid)),
    ]);

    const checkout = worktree ?? repoPath;
    const exists = (path: string): boolean => (checkout ? existsSync(join(checkout, path)) : false);
    let impact: ImpactEntry[] | null = null;
    let impactScanned = 0;

    if (options.impact !== false) {
        progress("scanning other open MRs for imports of removed modules and shared files");

        try {
            if (impactSource === "git" && !repoPath) {
                warnings.push("impact: --impact-source git needs a checkout (--repo); not scanned");
            } else {
                const scan =
                    impactSource === "git" && repoPath
                        ? await scanOpenMrsGit({ api, repoPath, self: mr, files, warnings })
                        : await scanOpenMrs({
                              api,
                              self: mr,
                              files,
                              concurrency: options.concurrency ?? 4,
                              limit: options.impactLimit ?? DEFAULT_IMPACT_LIMIT,
                              warnings,
                          });
                impact = scan.entries;
                impactScanned = scan.scanned;
            }
        } catch (error) {
            warnings.push(`impact: open-MR scan failed (${errorMessage(error)})`);
        }
    }

    const testPaths = testCandidates(files, exists);
    const facts: PrReviewFacts = {
        provider: "gitlab",
        host: api.host,
        project: projectPathOf(mr.web_url, api.project),
        iid,
        title: mr.title,
        author: mr.author?.username ?? "unknown",
        webUrl: mr.web_url,
        sourceBranch: mr.source_branch,
        targetBranch: mr.target_branch,
        baseSha,
        startSha: mr.diff_refs?.start_sha ?? baseSha,
        headSha,
        repoPath,
        worktree,
        worktreeHead,
        diffSource: git ? "git" : "api",
        files,
        discussions,
        drafts,
        removedModules: removedModules(files),
        impact,
        impactScanned,
        gates: selectGates(options.gates ?? [], files, exists),
        gateRunner: options.gateRunner ?? "list",
        worktreeHint: options.worktreeHint ?? null,
        testPaths,
        // The titles are read from the MR head commit in the worktree's object store, so uncommitted edits never show as MR titles.
        testCases:
            worktree && worktreeHead === headSha
                ? await collectTestCases({ files, testPaths }, revisionReader(worktree, headSha))
                : null,
        warnings,
    };
    log.debug(
        {
            iid,
            project: facts.project,
            files: files.length,
            diffSource: facts.diffSource,
            discussions: discussions.length,
            drafts: drafts.length,
            impact: impact?.length ?? null,
            gates: facts.gates.length,
            warnings: warnings.length,
        },
        "pr review facts collected"
    );

    return facts;
}

/** The first line a draft can anchor on: the first added line, else the first hunk start. */
export function firstChangedLine(file: DiffFile): number | null {
    for (const hunk of file.hunks) {
        const added = hunk.lines.find((line) => line.kind === "+");

        if (added) {
            return added.newLine;
        }
    }

    return file.hunks[0]?.newStart ?? null;
}

/** Where file links point: the MR worktree, else the checkout, else nowhere. */
export function linkBase(facts: Pick<PrReviewFacts, "worktree" | "repoPath">): string | null {
    return facts.worktree ?? facts.repoPath;
}

/** A checkout folder above `path`, for `--repo` given as a file inside it. */
export function checkoutOf(path: string): string {
    const root = gitResult(existsSync(path) ? path : dirname(path), ["rev-parse", "--show-toplevel"]);

    return root.exitCode === 0 && root.stdout ? root.stdout : path;
}
