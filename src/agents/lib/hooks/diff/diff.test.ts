import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    closeSync,
    constants,
    copyFileSync,
    existsSync,
    ftruncateSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { withSpawnCounter } from "@app/benchmark/lib/spawn-counter";
import { changeLogPathIn } from "@genesiscz/utils/agents/change-log";
import { env } from "@genesiscz/utils/env";
import { underCloudRoot } from "@genesiscz/utils/fs/cloud-placeholder";
import { gitDirsOf, mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { SafeJSON } from "@genesiscz/utils/json";
import { stripAnsi } from "@genesiscz/utils/string";
import { DEFAULT_HOOKS_CONFIG, type DiffConfig, defaultLogPath } from "../config";
import { auditDiffLog, auditHorizon, fileToolWrites, summarizeAudit } from "../diff-audit";
import {
    commandSlices,
    type DiffLogEntry,
    extendFromTranscripts,
    formatEntry,
    readDiffLog,
    readMessage,
} from "../diff-log";
import { isDeleted, statusEntries, untrackedFilesIn, untrackedFilesInEach } from "../git";
import { callDir, claimsRoot, mentionsRoot, sessionDir, touchesPath } from "../paths";
import { type HookPayload, parseHookPayload } from "../payload";
import { activeSessionsSince, SNAPSHOT_TTL_MS } from "./active-snapshot";
import {
    type AttributionContext,
    attribute,
    executedScripts,
    ownNamedSince,
    readOnlyCommand,
    recordTouches,
    rootIsOwn,
    scriptNames,
    scriptTexts,
    sessionWrites,
    unseenWriterIn,
} from "./attribution";
import { beforeCopier, beforeCopy, leftOutOfCapture } from "./before";
import { type CaptureResult, capturePre, captureRoots, harnessOwnFile } from "./capture";
import { claimChange, claimFileName } from "./claim";
import { classifyChange, type DiffCategory } from "./classify";
import { changedFiles } from "./collect";
import { commandDirs, namedArguments, programDirs, workDirs } from "./command-paths";
import { writeFullDiff } from "./full";
import { activeSessions, covers, fileTimesOf, mentionsFrom, mentionsOf, textPaths } from "./mentions";
import {
    assembleMessage,
    compactColour,
    type DiffBlock,
    fitPath,
    hasContext,
    highlightRange,
    hunkRange,
    renderPatch,
    themedDress,
    wordSpans,
    wrapVisible,
} from "./render";
import {
    blobBatches,
    blobHead,
    type CapturedEdit,
    captureChunks,
    capturedAfter,
    capturedBefore,
    capturedBefores,
    claimFileToolState,
    commandLines,
    composePostDiff,
    type DiffDecision,
    deferredTaskHeading,
    flushDeferred,
    modDrawsDiffs,
    modLoadedIn,
    noteFileToolInput,
    readHead,
    renamesIn,
    runDiffPost,
    silentReason,
    splitOthers,
    turnOf,
} from "./run";
import { createSyntaxEngineLoader, languageOf, syntaxRows } from "./syntax";
import { resolvePalette } from "./theme";
import { writerChanges } from "./writers";

let repo: string;
let calls = 0;

function git(args: string[]): void {
    spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: process.env });
}

/** A fresh tool-call id per capture, so no two cases share a before-state. */
function payload(overrides: Partial<HookPayload> = {}): HookPayload {
    return {
        event: "PostToolUse",
        tool: "Bash",
        cwd: repo,
        sessionId: "gt-diff-test",
        toolUseId: `call-${calls}`,
        command: "true",
        model: "",
        harness: "claude",
        caller: "claude",
        nativeDiffFiles: [],
        raw: {},
        ...overrides,
    };
}

function begin(overrides: Partial<HookPayload> = {}, diff: DiffConfig = DEFAULT_HOOKS_CONFIG.diff): HookPayload {
    calls += 1;

    const next = payload(overrides);

    capturePre(next, diff);

    return next;
}

/**
 * Every case starts with no other session at work. The cases share temp repositories, and the pre phase of an
 * earlier case's session would make each of them a root "another session works in" (rule `own-root`).
 */
beforeEach(() => {
    let names: string[] = [];

    try {
        names = readdirSync(mentionsRoot());
    } catch {
        // No session has indexed anything yet.
    }

    for (const name of names.filter((item) => item.endsWith(".json"))) {
        rmSync(join(mentionsRoot(), name), { force: true });
    }

    // The ledger too: a call's start has whole seconds, so a touch of the case before overlaps this one.
    rmSync(touchesPath(), { force: true });
});

beforeAll(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "gt-capture-")));
    git(["init", "-q"]);
    git(["config", "user.email", "probe@local"]);
    git(["config", "user.name", "probe"]);
    writeFileSync(join(repo, "kept.ts"), "alpha\nbravo\ncharlie\ndelta\necho\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
});

afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir("claude", "gt-diff-test"), { recursive: true, force: true });
});

describe("capturePre", () => {
    it("captures a dirty file so the post phase can diff against it", () => {
        writeFileSync(join(repo, "kept.ts"), "alpha\nDIRTY\ncharlie\ndelta\necho\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        expect(readFileSync(join(dir, "1", "kept.ts"), "utf8")).toBe("alpha\nDIRTY\ncharlie\ndelta\necho\n");
        expect(existsSync(join(dir, "stamp"))).toBe(true);

        git(["checkout", "--", "kept.ts"]);
    });

    it("finds the repository root of the cwd and stops at maxRoots", () => {
        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        expect(existsSync(join(dir, "roots.txt"))).toBe(true);
    });
});

describe("changedFiles", () => {
    it("expands a wholly untracked directory into its files", () => {
        mkdirSync(join(repo, "scratch"), { recursive: true });
        writeFileSync(join(repo, "scratch/deep.ts"), "one\n");

        const found = changedFiles({ root: repo, since: Date.now() - 60_000, config: DEFAULT_HOOKS_CONFIG.diff });

        expect(found.map((file) => file.path)).toContain(join(repo, "scratch/deep.ts"));
        expect(found.find((file) => file.path.endsWith("deep.ts"))?.untracked).toBe(true);
    });

    it("ignores a file older than the stamp", () => {
        const found = changedFiles({ root: repo, since: Date.now() + 60_000, config: DEFAULT_HOOKS_CONFIG.diff });

        expect(found.filter((file) => !file.deleted)).toEqual([]);
    });
});

describe("renderPatch", () => {
    it("counts additions and removals and keeps context", () => {
        const patch = [
            "diff --git a/x b/x",
            "--- a/x",
            "+++ b/x",
            "@@ -1,3 +1,3 @@",
            " one",
            "-two",
            "+TWO",
            " three",
        ].join("\n");

        const rendered = renderPatch(patch);

        expect(rendered.added).toBe(1);
        expect(rendered.removed).toBe(1);
        expect(rendered.body.length).toBe(4);
    });

    it("returns an empty body when there is no hunk", () => {
        expect(renderPatch("").body).toEqual([]);
    });

    it("tags which lines are the change, because that is what the budget spends on first", () => {
        const patch = ["@@ -1,3 +1,3 @@", " one", "-two", "+TWO", " three"].join("\n");
        const rendered = renderPatch(patch);

        expect(rendered.body.map((line) => line.changed)).toEqual([false, true, true, false]);
        // A context line carries its absolute number, which is how colour is found later.
        expect(rendered.body.map((line) => line.at)).toEqual([1, null, null, 3]);
    });
});

describe("beforeCopy", () => {
    it("extracts a file captured inside a wholly untracked directory", () => {
        mkdirSync(join(repo, "scratch"), { recursive: true });
        writeFileSync(join(repo, "scratch/deep.ts"), "one\ntwo\nthree\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        writeFileSync(join(repo, "scratch/deep.ts"), "one\nTWO-EDIT\nthree\n");

        const copy = beforeCopy({ dir, root: repo, absolute: join(repo, "scratch/deep.ts") });

        expect(copy).not.toBeNull();
        expect(readFileSync(copy as string, "utf8")).toBe("one\ntwo\nthree\n");
    });

    it("answers null for a file that was clean when the command began", () => {
        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        expect(beforeCopy({ dir, root: repo, absolute: join(repo, "kept.ts") })).toBeNull();
    });

    it("extracts only the files the archive holds when asked for many", () => {
        mkdirSync(join(repo, "scratch"), { recursive: true });
        writeFileSync(join(repo, "scratch/deep.ts"), "one\ntwo\nthree\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");
        const asked: string[] = [];
        const copyOf = beforeCopier({
            dir,
            root: repo,
            copy: (args) => {
                asked.push(args.absolute);
                return beforeCopy(args);
            },
        });
        const clean = Array.from({ length: 20 }, (_, i) => copyOf(join(repo, `gone-${i}.ts`)));
        const copy = copyOf(join(repo, "scratch/deep.ts"));

        expect(clean.every((item) => item === null)).toBe(true);
        expect(asked).toEqual([join(repo, "scratch/deep.ts")]);
        expect(readFileSync(copy ?? "", "utf8")).toBe("one\ntwo\nthree\n");
    });
});

describe("runDiffPost", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };

    it("logs every file an editing command touched, past the render cap; a read-only command stops at it", () => {
        const capped = { ...plain, diff: { ...plain.diff, maxFiles: 1 } };
        const seen = (command: string) => {
            const current = begin({ command }, capped.diff);
            writeFileSync(join(repo, "cap-a.ts"), "a\n");
            writeFileSync(join(repo, "cap-b.ts"), "b\n");
            let logged: string[] = [];
            const decision = runDiffPost({
                payload: current,
                config: capped,
                record: (_payload, captures) => {
                    logged = captures.map((item) => item.path);
                },
            });
            rmSync(join(repo, "cap-a.ts"));
            rmSync(join(repo, "cap-b.ts"));
            return { rendered: decision.files.length, logged: logged.map((path) => relative(repo, path)).sort() };
        };

        // Other cases in this shared repo can leave a file changed within the same second, so
        // the editing case checks for its two files rather than an exact list.
        const editing = seen("perl -pi -e 's/a/b/' cap-a.ts cap-b.ts");
        expect(editing.rendered).toBe(1);
        expect(editing.logged).toEqual(expect.arrayContaining(["cap-a.ts", "cap-b.ts"]));
        expect(seen("true")).toMatchObject({ rendered: 1, logged: [expect.any(String)] });
    });

    it("a clean tracked file's before-state comes from the commit the command started on", () => {
        const current = begin({ command: "perl -pi -e 's/bravo/BRAVO/' kept.ts" }, plain.diff);
        writeFileSync(join(repo, "kept.ts"), "alpha\nBRAVO\ncharlie\ndelta\necho\n");
        let kept: CapturedEdit | undefined;
        runDiffPost({
            payload: current,
            config: plain,
            record: (_payload, captures) => {
                kept = captures.find((item) => item.path.endsWith("kept.ts"));
            },
        });
        git(["checkout", "--", "kept.ts"]);

        expect(kept?.before).toBeNull();
        expect(kept?.gitBase?.root).toBe(repo);
        expect(kept ? capturedBefore(kept).after?.toString("utf8") : undefined).toBe(
            "alpha\nbravo\ncharlie\ndelta\necho\n"
        );
    });

    it("a file the harness rendered natively still reaches the change log", () => {
        const current = begin(
            { command: "perl -pi -e 's/bravo/NATIVE/' kept.ts", nativeDiffFiles: [join(repo, "kept.ts")] },
            plain.diff
        );
        writeFileSync(join(repo, "kept.ts"), "alpha\nNATIVE\ncharlie\ndelta\necho\n");
        let logged: string[] = [];
        const decision = runDiffPost({
            payload: current,
            config: plain,
            record: (_payload, captures) => {
                logged = captures.map((item) => relative(repo, item.path));
            },
        });
        git(["checkout", "--", "kept.ts"]);

        expect(decision.files).toEqual([]);
        expect(logged).toContain("kept.ts");
    });

    it("a dirty file the capture left out gets no git before-state", () => {
        const current = begin({ command: "perl -pi -e 's/bravo/LEFT/' kept.ts" }, plain.diff);
        writeFileSync(join(callDir("claude", "gt-diff-test", current.toolUseId ?? ""), "1.left"), "kept.ts\n");
        writeFileSync(join(repo, "kept.ts"), "alpha\nLEFT\ncharlie\ndelta\necho\n");
        let kept: CapturedEdit | undefined;
        runDiffPost({
            payload: current,
            config: plain,
            record: (_payload, captures) => {
                kept = captures.find((item) => item.path.endsWith("kept.ts"));
            },
        });
        git(["checkout", "--", "kept.ts"]);

        expect(kept?.before).toBeNull();
        expect(kept?.gitBase).toBeUndefined();
    });

    it("leaves a changed file under a cloud storage folder out of the change log, whose read would download it", () => {
        const cloud = join(repo, "Library", "CloudStorage", "Provider-log");
        const note = join(cloud, "note.md");
        const control = join(repo, "cloud-control.ts");

        mkdirSync(cloud, { recursive: true });
        // Dirty before the command, so the pre phase leaves it out of the capture, as it does a placeholder.
        writeFileSync(note, "alpha\n");

        try {
            const current = begin({ command: `perl -pi -e 's/a/b/' cloud-control.ts ${note}` }, plain.diff);
            writeFileSync(note, "bravo\n");
            writeFileSync(control, "made\n");
            let logged: string[] = [];
            runDiffPost({
                payload: current,
                config: plain,
                record: (_payload, captures) => {
                    logged = captures.map((item) => item.path);
                },
            });

            // The control file is the positive case: the recorder ran and got the command's other file.
            expect(logged).toContain(control);
            expect(logged).not.toContain(note);
        } finally {
            rmSync(join(repo, "Library"), { recursive: true, force: true });
            rmSync(control, { force: true });
        }
    });

    it("hands the change log the call's exact start, so a file born earlier in the same second is not the call's", () => {
        // 🛑 `tools rm` counts a file as made by a Bash call when it was born at or after the row's `began`. The row
        // took the whole-second `stamp`, so a person's file born earlier in that second, which the call only changed,
        // passed as the call's own and could be deleted with no request.
        const earlier = join(repo, "born-before.ts");

        writeFileSync(earlier, "a person's file\n");

        try {
            const born = lstatSync(earlier).birthtimeMs;
            const current = begin({ command: `perl -pi -e 's/person/agent/' ${earlier}` }, plain.diff);
            const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");
            const started = Number(readFileSync(join(dir, "started-ms"), "utf8"));

            // The stamp's second is the one the file was born in, as when the call follows it within the second.
            writeFileSync(join(dir, "stamp"), String(Math.floor(born / 1000)));
            writeFileSync(earlier, "an agent's edit\n");

            let window: { since: number; began?: number } | undefined;
            runDiffPost({
                payload: current,
                config: plain,
                record: (_payload, _captures, seen) => {
                    window = seen;
                },
            });

            // The positive control: the rounded start admits the earlier file, which is what the row used to carry.
            expect(window?.since).toBeLessThanOrEqual(born);
            expect(window?.began).toBe(started);
            expect(window?.began).toBeGreaterThan(born);
        } finally {
            rmSync(earlier, { force: true });
        }
    });

    it("git before-states come back per file, in order, with a missing path empty", () => {
        const base = { root: repo, base: "HEAD" };
        const read = capturedBefores([
            { path: join(repo, "kept.ts"), before: null, deleted: false, gitBase: base },
            { path: join(repo, "no-such-file.ts"), before: null, deleted: false, gitBase: base },
            { path: join(repo, "kept.ts"), before: null, deleted: false, gitBase: base },
        ]);

        expect(read.map((bytes) => bytes.after?.toString("utf8") ?? null)).toEqual([
            "alpha\nbravo\ncharlie\ndelta\necho\n",
            null,
            "alpha\nbravo\ncharlie\ndelta\necho\n",
        ]);
    });

    it("a size check past 1 MiB of output still reads the before-states (a codemod over thousands of files)", () => {
        const base = { root: repo, base: "HEAD" };
        // 3600 lines of about 330 bytes each: past the 1 MiB default with few lines to look up.
        const deep = join("x".repeat(150), "y".repeat(150));
        const missing = Array.from({ length: 3_600 }, (_, index) => ({
            path: join(repo, "generated", `${deep}-${index}.ts`),
            before: null,
            deleted: false,
            gitBase: base,
        }));
        const read = capturedBefores([
            ...missing,
            { path: join(repo, "kept.ts"), before: null, deleted: false, gitBase: base },
        ]);

        expect(read.at(-1)?.after?.toString("utf8")).toBe("alpha\nbravo\ncharlie\ndelta\necho\n");
    });

    it("an editing command's captures are recorded in chunks with bounded bytes, never all at once", () => {
        const sizes: Record<string, number> = { "/r/a": 40, "/r/b": 30, "/copy/b": 30, "/r/c": 10, "/r/d": 90 };
        const size = (path: string) => sizes[path] ?? 0;
        const plan = captureChunks(
            [
                { path: "/r/a", before: null, deleted: false, gitBase: { root: "/r", base: "HEAD" } },
                { path: "/r/b", before: "/copy/b", deleted: false },
                { path: "/r/c", before: null, deleted: true, gitBase: { root: "/r", base: "HEAD" } },
                { path: "/r/d", before: null, deleted: false },
            ],
            { chunkBytes: 100, size }
        );

        // a: 40 + 40 (git stands in at its current size), b: 30 + 30 starts a new chunk, a deleted c
        // counts nothing, and d's 90 does not fit beside b.
        expect(plan.map((chunk) => chunk.map((item) => item.path))).toEqual([["/r/a"], ["/r/b", "/r/c"], ["/r/d"]]);
        expect(captureChunks([])).toEqual([[]]);
    });

    it("git before-states are read in byte-bounded batches, and past the total the rest get none", () => {
        const wanted = [10, 30, 30, 50, 40].map((size, index) => ({ index, size }));
        const plan = blobBatches(wanted, { batchBytes: 60, totalBytes: 130 });

        // 10+30 fit one batch, the next 30 would pass 60; 50 alone; 40 would pass the 130 total.
        expect(plan.batches.map((batch) => batch.map((item) => item.size))).toEqual([[10, 30], [30], [50]]);
        expect(plan.dropped).toBe(1);
        expect(blobBatches([{ index: 0, size: 90 }], { batchBytes: 60, totalBytes: 130 }).batches).toEqual([
            [{ index: 0, size: 90 }],
        ]);
    });

    it("reports only what this command changed", () => {
        const current = begin();

        writeFileSync(join(repo, "kept.ts"), "alpha\nAFTER\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("AFTER");
        expect(decision.message).toContain("(+1 -1)");
    });

    it("does not blame this command for a change that was already in the worktree", () => {
        writeFileSync(join(repo, "kept.ts"), "alpha\nPRE-EXISTING\ncharlie\ndelta\necho\n");

        const current = begin();

        writeFileSync(join(repo, "kept.ts"), "alpha\nPRE-EXISTING\ncharlie\ndelta\nECHO-NEW\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("ECHO-NEW");
        expect(decision.message).toContain("(+1 -1)");

        git(["checkout", "--", "kept.ts"]);
    });

    it("stands down for a file the harness already rendered", () => {
        const current = begin({ nativeDiffFiles: [join(repo, "kept.ts")] });

        writeFileSync(join(repo, "kept.ts"), "alpha\nAGAIN\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("silent");
        expect(decision.reason).toContain("already rendered natively");

        git(["checkout", "--", "kept.ts"]);
    });

    it("still reports when the native payload is present but empty", () => {
        const current = begin({ nativeDiffFiles: [] });

        writeFileSync(join(repo, "kept.ts"), "alpha\nEMPTY-PAYLOAD\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("EMPTY-PAYLOAD");

        git(["checkout", "--", "kept.ts"]);
    });

    it("says nothing when the command changed no file", () => {
        const current = begin();

        expect(runDiffPost({ payload: current, config: plain }).decision).toBe("silent");
    });

    it("shows a new file whole once, then only its delta", () => {
        const first = begin();

        writeFileSync(join(repo, "fresh.ts"), "one\ntwo\nthree\n");

        const initial = runDiffPost({ payload: first, config: plain });

        expect(initial.message).toContain("Added");
        expect(initial.message).toContain("two");

        const second = begin();

        writeFileSync(join(repo, "fresh.ts"), "one\nTWO-CHANGED\nthree\n");

        const delta = runDiffPost({ payload: second, config: plain });

        expect(delta.message).toContain("Updated");
        expect(delta.message).toContain("TWO-CHANGED");
        expect(delta.message).toContain("(+1 -1)");
    });

    it("reports an edit to a file inside a wholly untracked directory", () => {
        // 🛑 Known defect 1 in the prototype: the log showed one candidate and then
        // `decision: silent`. git collapses such a directory to one `?? scratch/` entry,
        // and appending inside it does not change the directory's mtime.
        mkdirSync(join(repo, "deep"), { recursive: true });
        writeFileSync(join(repo, "deep/nested.ts"), "one\ntwo\nthree\n");

        const first = begin();

        writeFileSync(join(repo, "deep/nested.ts"), "one\ntwo\nthree\nfour\n");
        expect(runDiffPost({ payload: first, config: plain }).message).toContain("four");

        const second = begin();

        writeFileSync(join(repo, "deep/nested.ts"), "one\nTWO-EDIT\nthree\nfour\n");

        const delta = runDiffPost({ payload: second, config: plain });

        expect(delta.decision).toBe("emitted");
        expect(delta.message).toContain("TWO-EDIT");
        expect(delta.message).toContain("(+1 -1)");
    });

    it("reports a staged deletion, which a plain `git diff` cannot see", () => {
        const current = begin();

        git(["rm", "-qf", "kept.ts"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("Deleted");

        git(["checkout", "HEAD", "--", "kept.ts"]);
    });
});

describe("paths git would C-quote", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };

    it("reports an edit to a path with a space in its name", () => {
        // `git status --porcelain` renders this as `?? "a file.ts"`. Reading that string as
        // a path looks for a file whose name starts with a quote, finds nothing, and the
        // hook goes silent on a file that plainly changed. `-z` never quotes.
        writeFileSync(join(repo, "a file.ts"), "one\ntwo\n");

        const first = begin();

        writeFileSync(join(repo, "a file.ts"), "one\nTWO-EDITED\n");

        const decision = runDiffPost({ payload: first, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toContain(join(repo, "a file.ts"));
        expect(decision.message).toContain("TWO-EDITED");
        expect(decision.message).toContain("(+1 -1)");

        rmSync(join(repo, "a file.ts"), { force: true });
    });

    it("reports an edit to a path with a non-ASCII name", () => {
        writeFileSync(join(repo, "příliš.ts"), "one\ntwo\n");

        const first = begin();

        writeFileSync(join(repo, "příliš.ts"), "one\nZLUTOUCKY\n");

        const decision = runDiffPost({ payload: first, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("ZLUTOUCKY");

        rmSync(join(repo, "příliš.ts"), { force: true });
    });
});

describe("a command that edits a sibling repository", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let other: string;

    beforeAll(() => {
        other = realpathSync(mkdtempSync(join(tmpdir(), "gt-sibling-")));

        const run = (args: string[]) =>
            spawnSync("git", ["-C", other, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(other, "sibling.ts"), "one\ntwo\nthree\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);
    });

    afterAll(() => {
        rmSync(other, { recursive: true, force: true });
    });

    it("finds the second repository the command names and reports its absolute path", () => {
        // The harness's own renderer snapshots the CWD repository only, so a `cd` into a
        // sibling repo is exactly the case it renders nothing for.
        const current = begin({ command: `cd ${other} && python3 - <<'PY'\nPY` });

        writeFileSync(join(other, "sibling.ts"), "one\nTWO-IN-SIBLING\nthree\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toContain(join(other, "sibling.ts"));
        expect(decision.message).toContain("TWO-IN-SIBLING");
    });

    // Session a1523c66, 2026-11-24: from a cwd in one checkout, `fable-replace … --cwd <second checkout>` and then
    // `bun renames.ts '<second checkout>' …` edited the second one, and the hook watched only the first.
    it("finds the repository the command hands a program through a folder flag", () => {
        const current = begin({ command: `bun /opt/none/edit.ts --spec /opt/none/a.frspec --cwd '${other}' --quiet` });

        writeFileSync(join(other, "sibling.ts"), "one\nTWO-VIA-CWD-FLAG\nthree\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toEqual([join(other, "sibling.ts")]);
        expect(stripAnsi(decision.message ?? "")).toContain("+TWO-VIA-CWD-FLAG");
    });

    it("finds the repository a script runner gets as its top folder", () => {
        const current = begin({ command: `bun '/opt/none/renames.ts' '${other}' '[{"from":"A","to":"B"}]'` });

        writeFileSync(join(other, "sibling.ts"), "one\nTWO-VIA-ARGUMENT\nthree\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toEqual([join(other, "sibling.ts")]);
        expect(stripAnsi(decision.message ?? "")).toContain("+TWO-VIA-ARGUMENT");
    });

    it("finds the repository a script runner gets a folder inside of", () => {
        mkdirSync(join(other, "packages", "a"), { recursive: true });

        const current = begin({ command: `bun '/opt/none/codemod.ts' '${other}/packages/a'` });

        writeFileSync(join(other, "sibling.ts"), "one\nTWO-VIA-SUBFOLDER\nthree\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toEqual([join(other, "sibling.ts")]);
        expect(stripAnsi(decision.message ?? "")).toContain("+TWO-VIA-SUBFOLDER");
    });

    it("reads a folder flag or a repository argument as a program folder, and nothing else", () => {
        const parent = dirname(other);
        const leaf = basename(other);

        const spaced = join(parent, "other checkout");
        mkdirSync(spaced);
        expect(programDirs(`bun x.ts --cwd='${spaced}'`, repo)).toEqual([spaced]);
        expect(programDirs(`git -C ${parent} -C '${leaf}' apply fix.patch`, repo)).toContain(other);
        expect(programDirs(`bun x.ts --cwd ${other}`, repo)).toEqual([other]);
        expect(programDirs(`bun x.ts --cwd='${other}'`, repo)).toEqual([other]);
        expect(programDirs(`git -C "${other}" apply fix.patch`, repo)).toEqual([other]);
        expect(programDirs(`make --directory ${other} build`, repo)).toEqual([other]);
        // A relative value is read from the folder the command is in at that point.
        expect(programDirs(`cd ${parent} && bun x.ts --cwd ${leaf}`, repo)).toEqual([other]);
        expect(programDirs(`O=${other}; bun x.ts --cwd "$O"`, repo)).toEqual([other]);
        // `grep -C 3` names a number; the cwd is no program folder of its own; a file is no top folder.
        expect(programDirs("grep -C 3 needle kept.ts", repo)).toEqual([]);
        // After `--` a `--cwd` is an operand, not a working folder.
        expect(programDirs(`sed -i -- 's/old/new/' src/a.ts --cwd ${other}`, repo)).toEqual([]);
        expect(programDirs(`sed -i --cwd ${other} -- 's/old/new/' src/a.ts`, repo)).toEqual([other]);
        expect(programDirs(`bun x.ts --cwd ${repo}`, repo)).toEqual([]);
        expect(programDirs(`bun x.ts ${other}/sibling.ts`, repo)).toEqual([]);
        // Only a script runner's argument counts, and only a folder inside a repository, as that repository's top.
        expect(programDirs(`cp -R ${other} /opt/none/copy`, repo)).toEqual([]);
        expect(programDirs(`bun x.ts ${parent}`, repo)).toEqual([]);
        mkdirSync(join(other, "packages", "a"), { recursive: true });
        mkdirSync(join(repo, "out"), { recursive: true });
        expect(programDirs(`bun x.ts ${other}/packages/a`, repo)).toEqual([other]);
        // A link outside every checkout that points into one belongs to that checkout.
        const link = join(parent, "link-to-a");
        symlinkSync(join(other, "packages", "a"), link);
        expect(programDirs(`bun x.ts ${link}`, repo)).toEqual([realpathSync(other)]);
        // A link inside a checkout that points outside every checkout belongs to none, not to the link's checkout.
        const outward = join(other, "link-out");
        symlinkSync(parent, outward);
        expect(programDirs(`bun x.ts ${outward}`, repo)).toEqual([]);
        rmSync(outward);
        expect(programDirs(`cd ${parent} && bun x.ts ${leaf}/packages`, repo)).toEqual([other]);
        expect(programDirs(`cp -R ${other}/packages/a /opt/none/copy`, repo)).toEqual([]);
        // A folder inside the repository the command already works in (an output folder) costs no second root.
        expect(programDirs(`bun x.ts ${repo}/out`, repo)).toEqual([]);
        expect(programDirs("bun x.ts out", repo)).toEqual([]);
        // The `cd` folders stay where they were: the shell moves there, no program is handed one.
        expect(commandDirs(`bun x.ts --cwd ${other}`, repo)).toEqual([repo]);
        // The pre phase and the post phase read a named path against the same folders.
        expect(workDirs(`bun x.ts --cwd ${other} src/a.ts`, repo, false)).toEqual([repo, other]);
        expect(workDirs(`bun x.ts --cwd ${other} src/a.ts`, repo, true)).toEqual([repo]);
    });

    it("gives a command that only reads no program folder, so `git -C <dir> log` costs no second root", () => {
        expect(
            captureRoots({ ...payload(), command: `git -C ${other} log --oneline -3` }, DEFAULT_HOOKS_CONFIG.diff)
        ).toEqual([repo]);
        expect(
            captureRoots({ ...payload(), command: `git -C ${other} apply fix.patch` }, DEFAULT_HOOKS_CONFIG.diff)
        ).toEqual([repo, other]);
    });
});

describe("the diffs that went missing on 2026-11-01", () => {
    // `tools agents hooks diff log` and the transcripts of 2026-11-01 named three shapes whose real edit printed
    // nothing: a `cd` whose separator touches its target (`cd <repo>; sed -i …`), a `cd` into a variable built from
    // another one (`W=$S/worktrees/x; cd $W && sed -i …`), and a rewrite of a file in a session's temp scratch folder
    // (`cd /tmp/cc/<project>/<session>/gc-rules && python3 - <<'EOF'`, which `showTempScratch` hid since 2026-10-15).
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let other: string;
    const inOther = (args: string[]) =>
        spawnSync("git", ["-C", other, ...args], { encoding: "utf8", env: process.env });

    beforeAll(() => {
        other = realpathSync(mkdtempSync(join(tmpdir(), "gt-missed-")));
        inOther(["init", "-q"]);
        inOther(["config", "user.email", "probe@local"]);
        inOther(["config", "user.name", "probe"]);
        writeFileSync(join(other, "edited.ts"), "one\ntwo\nthree\n");
        inOther(["add", "-A"]);
        inOther(["commit", "-qm", "init"]);
    });

    afterAll(() => {
        rmSync(other, { recursive: true, force: true });
    });

    it("follows a cd whose separator touches its target", () => {
        for (const command of [
            `cd ${other}; bun x`,
            `cd ${other}&& bun x`,
            `(cd ${other}; bun x)`,
            `cd ${other}|| exit 1`,
        ]) {
            expect(commandDirs(command, repo)).toEqual([repo, other]);
        }
    });

    it("follows a cd into a variable whose value starts with another variable", () => {
        const parent = dirname(other);
        const leaf = basename(other);

        expect(commandDirs(`B=${parent}; W=$B/${leaf}; cd $W && bun x`, repo)).toEqual([repo, other]);
        expect(commandDirs(`B=${parent}\nW="$B/${leaf}"\ncd "$W" && bun x`, repo)).toEqual([repo, other]);
        // Left to right inside one assignment statement, as the shell assigns them.
        expect(commandDirs(`B=${parent} W=$B/${leaf}; cd $W && bun x`, repo)).toEqual([repo, other]);
    });

    it("follows cd ~ to the home folder, as the shell expands it", () => {
        expect(commandDirs("cd ~ && bun x", repo)).toEqual([repo, homedir()]);
        expect(commandDirs("cd ~/; bun x", repo)).toEqual([repo, homedir()]);
        // An unquoted `~` in an assignment is expanded when the shell assigns it.
        expect(commandDirs("W=~; cd $W && bun x", repo)).toEqual([repo, homedir()]);
    });

    it("reads a quoted ~ as a folder named ~, which the shell does not expand", () => {
        const tilde = join(other, "~", "sub");

        mkdirSync(tilde, { recursive: true });

        try {
            // The folder called `~` is the positive control: it is followed, the home folder is not.
            expect(commandDirs(`cd "~/sub" && bun x`, other)).toEqual([other, tilde]);
            expect(commandDirs(`cd '~' && bun x`, repo)).toEqual([repo]);
            expect(commandDirs(`cd "~" && bun x`, repo)).toEqual([repo]);
            expect(commandDirs(`W='~/sub'; cd "$W" && bun x`, other)).toEqual([other, tilde]);
        } finally {
            rmSync(join(other, "~"), { recursive: true, force: true });
        }
    });

    it("diffs a relative edit after `cd <repo>;` in the repository the command moved to", () => {
        const current = begin({ command: `cd ${other}; sed -i '' 's/two/TWO/' edited.ts` });

        writeFileSync(join(other, "edited.ts"), "one\nGLUED-CD-EDIT\nthree\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toContain(join(other, "edited.ts"));
        expect(stripAnsi(decision.message ?? "")).toContain("GLUED-CD-EDIT");
        inOther(["checkout", "-q", "--", "edited.ts"]);
    });

    it("shows a rewrite of an existing file in a temp scratch folder by default", () => {
        const scratch = realpathSync(mkdtempSync(join(tmpdir(), "gt-scratch-")));
        const rules = join(scratch, "find-fd.ts");

        try {
            writeFileSync(rules, "const REACH = 4;\n");

            const current = begin({
                command: `cd ${scratch} && python3 - <<'EOF'\np = "find-fd.ts"\ns = open(p).read()\nopen(p, "w").write(s.replace("4", "5"))\nEOF`,
            });

            writeFileSync(rules, "const REACH = 5; // SCRATCH-REWRITE\n");

            const decision = runDiffPost({ payload: current, config: plain });

            expect(decision.files).toContain(rules);
            expect(stripAnsi(decision.message ?? "")).toContain("SCRATCH-REWRITE");
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    it("says which setting hid a scratch file or a created one, instead of `no change`", () => {
        const scratch = realpathSync(mkdtempSync(join(tmpdir(), "gt-scratch-")));
        const rules = join(scratch, "find-fd.ts");
        const made = join(scratch, "made.ts");
        const off = { ...plain, diff: { ...plain.diff, showTempScratch: false } };

        try {
            writeFileSync(rules, "const REACH = 4;\n");

            const hidden = begin({ command: `sed -i '' s/4/5/ ${rules}` }, off.diff);
            writeFileSync(rules, "const REACH = 5;\n");

            const scratchDecision = runDiffPost({ payload: hidden, config: off });

            expect(scratchDecision.files).toEqual([]);
            expect(scratchDecision.reason).toContain("diff.showTempScratch");

            const created = begin({ command: `cat > ${made} <<'EOF'\nx\nEOF` });
            writeFileSync(made, "x\n");

            const createdDecision = runDiffPost({ payload: created, config: plain });

            expect(createdDecision.files).toEqual([]);
            expect(createdDecision.reason).toContain("diff.namedPathsShowCreated");
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });
});

describe("the emergency stop", () => {
    it("AGENTS_HOOKS_DISABLE=1 makes the PreToolUse entrypoint do nothing at all", () => {
        const entry = join(import.meta.dir, "..", "..", "..", "bin", "hook-pre.ts");
        const payload = SafeJSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            cwd: repo,
            session_id: "disabled-probe",
            tool_use_id: "disabled-call",
            tool_input: { command: "git push --force origin main" },
        });
        const run = spawnSync("bun", [entry], {
            input: payload,
            encoding: "utf8",
            env: { ...process.env, AGENTS_HOOKS_DISABLE: "1" },
        });

        expect(run.status).toBe(0);
        expect(run.stdout).toBe("");
        expect(existsSync(callDir("claude", "disabled-probe", "disabled-call"))).toBe(false);
    });

    it("without it, the same payload is denied", () => {
        const entry = join(import.meta.dir, "..", "..", "..", "bin", "hook-pre.ts");
        const home = mkdtempSync(join(tmpdir(), "gt-stop-home-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools", "agents", "hooks.json"), SafeJSON.stringify({ shadow: false }));

        const run = spawnSync("bun", [entry], {
            input: SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                cwd: repo,
                session_id: "stop-probe",
                tool_use_id: "stop-call",
                tool_input: { command: "git push --force origin main" },
            }),
            encoding: "utf8",
            env: { ...process.env, GENESIS_TOOLS_HOME: home, AGENTS_HOOKS_DISABLE: "" },
        });

        expect(run.stdout).toContain('"permissionDecision":"deny"');
        expect(run.stdout).toContain("git-push-force-without-lease");

        rmSync(home, { recursive: true, force: true });
    });
});

describe("review fixes", () => {
    function runPre(home: string, session: string): void {
        const entry = join(import.meta.dir, "..", "..", "..", "bin", "hook-pre.ts");

        spawnSync("bun", [entry], {
            input: SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                cwd: repo,
                session_id: session,
                tool_use_id: "call-1",
                tool_input: { command: "cat kept.ts" },
            }),
            encoding: "utf8",
            env: { ...process.env, GENESIS_TOOLS_HOME: home, AGENTS_HOOKS_DISABLE: "" },
        });
    }

    it("the installed pre hook honours a per-harness diff override", () => {
        // It sized and gated the capture with the shared `config.diff`, so a harness whose diff
        // is off still had its dirty files copied, and the post phase then skipped the cleanup.
        const off = mkdtempSync(join(tmpdir(), "gt-harness-off-"));
        const on = mkdtempSync(join(tmpdir(), "gt-harness-on-"));

        for (const [home, diff] of [
            [off, { enabled: true, harnesses: { claude: { enabled: false } } }],
            [on, { enabled: true }],
        ] as const) {
            mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
            writeFileSync(
                join(home, ".genesis-tools", "agents", "hooks.json"),
                SafeJSON.stringify({ shadow: false, diff })
            );
        }

        writeFileSync(join(repo, "kept.ts"), "alpha\nHARNESS-PROBE\n");
        runPre(off, "harness-off");
        runPre(on, "harness-on");

        expect(existsSync(callDir("claude", "harness-off", "call-1"))).toBe(false);
        expect(existsSync(callDir("claude", "harness-on", "call-1"))).toBe(true);

        git(["checkout", "--", "kept.ts"]);
        rmSync(off, { recursive: true, force: true });
        rmSync(on, { recursive: true, force: true });
        // A capture with no post phase reads as a command still running in `repo`, which makes
        // every later unnamed change there ambiguous for the other sessions in this file.
        rmSync(sessionDir("claude", "harness-on"), { recursive: true, force: true });
    });
});

describe("the capture is private and option-safe", () => {
    it("creates the capture directory 0700 and its files 0600", () => {
        writeFileSync(join(repo, "kept.ts"), "alpha\nMODE-PROBE\ncharlie\ndelta\necho\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        // A capture holds copies of dirty files, which can include a `.env` a command just
        // wrote. On Linux and in CI `tmpdir()` is a world-readable /tmp, so the platform
        // cannot be relied on for this.
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, "1")).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, "1", "kept.ts")).mode & 0o777).toBe(0o600);
        expect(statSync(join(dir, "stamp")).mode & 0o777).toBe(0o600);

        git(["checkout", "--", "kept.ts"]);
    });

    it("captures a file whose name looks like a tar option", () => {
        // Any writer of the repository can create a file called `-C`. Without a `--`
        // terminator tar reads it as an option, and `-C /` re-roots the archive.
        writeFileSync(join(repo, "-C"), "one\ntwo\n");

        const first = begin();

        writeFileSync(join(repo, "-C"), "one\nTWO-EDITED\n");

        const decision = runDiffPost({
            payload: first,
            config: {
                ...DEFAULT_HOOKS_CONFIG,
                diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" },
            },
        });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("TWO-EDITED");

        rmSync(join(repo, "-C"), { force: true });
    });
});

describe("captureRoots", () => {
    it("ignores a cd that only appears inside a quoted string", () => {
        const roots = captureRoots({ ...payload(), command: `echo "cd /etc" && ls` }, DEFAULT_HOOKS_CONFIG.diff);

        expect(roots).toEqual([repo]);
    });

    it("still takes a real cd target", () => {
        const roots = captureRoots({ ...payload(), command: `cd ${repo} && ls` }, DEFAULT_HOOKS_CONFIG.diff);

        expect(roots).toEqual([repo]);
    });

    it("takes a RELATIVE cd target, resolved against the cwd", () => {
        // `cd ../other-repo && …` is the ordinary way to reach a sibling, and an
        // absolute-only regex rendered nothing for the tree the command actually mutated.
        const nested = join(repo, "sub");

        mkdirSync(nested, { recursive: true });

        const roots = captureRoots({ ...payload(), cwd: nested, command: "cd .. && ls" }, DEFAULT_HOOKS_CONFIG.diff);

        expect(roots).toEqual([repo]);

        rmSync(nested, { recursive: true, force: true });
    });

    it("takes EVERY cd target, not just the first", () => {
        const roots = captureRoots(
            { ...payload(), command: `cd /nonexistent-aaa && cd ${repo} && ls` },
            DEFAULT_HOOKS_CONFIG.diff
        );

        expect(roots).toEqual([repo]);
    });

    it("reads a quoted target with a space in it", () => {
        const spaced = join(repo, "a dir");

        mkdirSync(spaced, { recursive: true });

        const roots = captureRoots({ ...payload(), command: `cd "${spaced}" && ls` }, DEFAULT_HOOKS_CONFIG.diff);

        expect(roots).toEqual([repo]);

        rmSync(spaced, { recursive: true, force: true });
    });

    it("skips `cd -` and a variable target rather than guessing", () => {
        const roots = captureRoots({ ...payload(), command: "cd - && cd $HOME && ls" }, DEFAULT_HOOKS_CONFIG.diff);

        expect(roots).toEqual([repo]);
    });

    it("never returns more roots than maxRoots", () => {
        const roots = captureRoots(
            { ...payload(), command: `cd ${repo} && cd /tmp && cd /usr && cd /var && cd /etc && ls` },
            { ...DEFAULT_HOOKS_CONFIG.diff, maxRoots: 1 }
        );

        expect(roots).toHaveLength(1);
    });
});

describe("hunkRange", () => {
    it("spans every hunk in the patch", () => {
        const patch = ["@@ -1,3 +1,3 @@", " a", "-b", "+B", " c", "@@ -40,2 +40,5 @@", " x", "+y"].join("\n");

        expect(hunkRange(patch)).toEqual({ from: 1, to: 44 });
    });

    it("treats a hunk with no count as one line", () => {
        expect(hunkRange("@@ -7 +7 @@")).toEqual({ from: 7, to: 7 });
    });

    it("is null when there is no hunk, so nothing is highlighted", () => {
        expect(hunkRange("")).toBeNull();
    });
});

describe("a staged deletion does not cost the root its capture", () => {
    it("still reports an edit made in the same command as a `git rm`", () => {
        // `git status` lists a staged deletion, but the file is gone from disk, so `tar`
        // cannot stat it and exits 1 — and one such entry used to discard the WHOLE archive,
        // leaving every other file in the root with no before-state. Observed live on
        // 2026-09-20 by the diagnostic this PR added.
        writeFileSync(join(repo, "doomed.ts"), "gone\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "doomed"]);
        git(["rm", "-qf", "doomed.ts"]);
        // A dirty file beside the deletion, which is what the capture must not lose.
        writeFileSync(join(repo, "kept.ts"), "alpha\nDIRTY-BEFORE\ncharlie\ndelta\necho\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        expect(existsSync(join(dir, "1", "kept.ts"))).toBe(true);

        writeFileSync(join(repo, "kept.ts"), "alpha\nSURVIVES-THE-DELETION\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({
            payload: current,
            config: {
                ...DEFAULT_HOOKS_CONFIG,
                diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" },
            },
        });

        expect(decision.message).toContain("SURVIVES-THE-DELETION");
        expect(decision.message).toContain("(+1 -1)");

        git(["checkout", "--", "kept.ts"]);
        git(["reset", "-q", "--hard", "HEAD"]);
    });
});

describe("an ambiguous cd target is refused, not guessed", () => {
    // `nextRawArgument` is a naive quote matcher over raw text. Handing a path the shell
    // never meant to `git -C` is worse than missing one root, so these are all skipped.
    const refused = [
        `cd 'a'b'c' && ls`,
        `cd "a""b" && ls`,
        "cd \\ /etc && ls",
        "cd $(cat dir) && ls",
        "cd `pwd` && ls",
        "cd $HOME && ls",
        "cd - && ls",
    ];

    it.each(refused)("refuses %j and keeps only the cwd root", (command) => {
        expect(captureRoots({ ...payload(), command }, DEFAULT_HOOKS_CONFIG.diff)).toEqual([repo]);
    });

    it("skips a target that does not exist rather than spawning git for it", () => {
        expect(
            captureRoots({ ...payload(), command: "cd /nonexistent-zzz-9 && ls" }, DEFAULT_HOOKS_CONFIG.diff)
        ).toEqual([repo]);
    });
});

describe("files the command NAMES rather than works in", () => {
    // Both shapes below were measured on 2026-09-21 producing a silent
    // `no change since this command began` while the file really had changed.
    // Its files live in a temp folder outside git, which `showTempScratch: false` hides; it is set on here explicitly.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, showTempScratch: true, columns: 0 },
    };
    let vault: string;
    let outside: string;

    beforeAll(() => {
        vault = realpathSync(mkdtempSync(join(tmpdir(), "gt-vault-")));

        const run = (args: string[]) =>
            spawnSync("git", ["-C", vault, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(vault, "wrapup.md"), "alpha\nbravo\ncharlie\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        outside = realpathSync(mkdtempSync(join(tmpdir(), "gt-outside-")));
        writeFileSync(join(outside, "MEMORY.md"), "one\ntwo\nthree\n");
    });

    afterAll(() => {
        rmSync(vault, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    });

    it("renders an edit to a repository the command names but never enters", () => {
        const note = join(vault, "wrapup.md");
        const current = begin({ command: `bun /x/resolve.ts log "${note}"` });

        writeFileSync(note, "alpha\nBRAVO-NAMED\ncharlie\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.files).toContain(note);
        expect(decision.message).toContain("BRAVO-NAMED");
        expect(decision.message).toContain("Updated");
    });

    it("renders an edit in a directory that is not a git repository at all", () => {
        const note = join(outside, "MEMORY.md");
        const current = begin({ command: `bun /x/cli.ts --out=${note}` });

        writeFileSync(note, "one\nTWO-OUTSIDE-GIT\nthree\n");

        expect(runDiffPost({ payload: current, config: plain }).message).toContain("TWO-OUTSIDE-GIT");
    });

    it("renders an edit made by a python heredoc that names the file only in its body", () => {
        const config = join(outside, "ssh-config");
        writeFileSync(config, "Host a\n  HostName 10.0.0.1\n");
        const current = begin({ command: `python3 - <<'EOF'\np='${config}'\nopen(p,'a').write('x')\nEOF` });

        writeFileSync(config, "Host a\n  HostName 10.0.0.1\nHost HEREDOC-ADDED\n");

        expect(runDiffPost({ payload: current, config: plain }).message).toContain("HEREDOC-ADDED");
    });

    it("shows only the shape of a change to a private key file, whose hunk lacks the key's markers", () => {
        const key = join(outside, "id_fixture");
        const body = (middle: string) =>
            [
                "-----BEGIN OPENSSH PRIVATE KEY-----",
                ...Array.from({ length: 20 }, (_, i) =>
                    i === 10 ? middle : `AAAAFIXTUREKEYLINE${String(i).padStart(2, "0")}`
                ),
                "-----END OPENSSH PRIVATE KEY-----",
                "",
            ].join("\n");
        writeFileSync(key, body("OLDFIXTURESECRETLINE"));
        const current = begin({ command: `bun /x/rotate.mjs ${key}` });

        writeFileSync(key, body("NEWFIXTURESECRETLINE"));
        const message = runDiffPost({ payload: current, config: plain }).message ?? "";

        expect(message).toContain("[redacted]");
        expect(message).not.toContain("FIXTURESECRETLINE");
        expect(message).not.toContain("AAAAFIXTUREKEYLINE");
    });

    it("shows the rows of a source file that only quotes a key marker, as a test fixture does", () => {
        const source = join(outside, "key-fixture.test.ts");
        const lines = (row: string) =>
            [`const KEY = ["-----BEGIN OPENSSH PRIVATE KEY-----", "x"];`, row, ""].join("\n");
        writeFileSync(source, lines("const a = 1;"));
        const current = begin({ command: `bun /x/edit.mjs ${source}` });

        writeFileSync(source, lines("const QUOTED_MARKER_ROW = 2;"));

        expect(runDiffPost({ payload: current, config: plain }).message ?? "").toContain("QUOTED_MARKER_ROW");
    });

    it("masks the cookie values of a browser login it shows", () => {
        const jar = join(outside, "localhost-3000.json");
        const cookie = (value: string) => `{"cookies":[{"name":"JSESSIONID","value":"${value}","httpOnly":true}]}`;
        writeFileSync(jar, cookie("OLD-SESSION-288F69E6"));
        const current = begin({ command: `bun /x/login.mjs ${jar}` });

        writeFileSync(jar, cookie("NEW-SESSION-4F456B42"));
        const message = runDiffPost({ payload: current, config: plain }).message ?? "";

        expect(message).toContain('"value":"[redacted]"');
        expect(message).not.toContain("SESSION-");
    });

    it("masks a changed cookie value whose hunk shows none of the jar's own keys", () => {
        // A formatted storageState: only the second cookie's value changes, and its three context lines
        // hold name, domain, path and expires, none of `cookies`, `httpOnly` or `sameSite`.
        const jar = join(outside, "storage-state.json");
        const state = (second: string) =>
            [
                "{",
                '  "cookies": [',
                "    {",
                '      "name": "first",',
                '      "value": "FIRST-SESSION-0A1B2C3D",',
                '      "domain": "localhost",',
                '      "path": "/",',
                '      "expires": -1,',
                '      "httpOnly": true,',
                '      "secure": false,',
                '      "sameSite": "Lax"',
                "    },",
                "    {",
                '      "name": "second",',
                '      "domain": "localhost",',
                '      "path": "/",',
                '      "expires": -1,',
                `      "value": "${second}",`,
                '      "secure": false,',
                '      "flagA": 1,',
                '      "flagB": 2,',
                '      "flagC": 3,',
                '      "httpOnly": true,',
                '      "sameSite": "Lax"',
                "    }",
                "  ]",
                "}",
                "",
            ].join("\n");
        writeFileSync(jar, state("OLD-SECOND-SESSION-11"));
        const current = begin({ command: `bun /x/login.mjs ${jar}` });

        writeFileSync(jar, state("NEW-SECOND-SESSION-22"));
        const message = runDiffPost({ payload: current, config: plain }).message ?? "";

        expect(message).toContain('"value": "[redacted]"');
        expect(message).not.toContain("SECOND-SESSION");
    });

    it("a read-only command that names an absolute path never claims a concurrent edit to it", () => {
        // `cat /abs/MEMORY.md` while another writer edits it: the change is not this session's.
        const note = join(outside, "MEMORY.md");
        writeFileSync(note, "one\ntwo\nthree\n");
        const current = begin({ command: `cat ${note}` });

        writeFileSync(note, "one\nTWO-BY-SOMEONE-ELSE\nthree\n");
        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files ?? []).not.toContain(note);
        expect(decision.message ?? "").not.toContain("TWO-BY-SOMEONE-ELSE");
    });

    it("stays quiet about a scratch file the command created, and prints it when asked", () => {
        // Two consecutive calls writing /tmp reports each got a 30-line block of a file the
        // command had just described in its own output. A creation found only through a
        // named path is off by default; an edit to a file that already existed still prints.
        const quiet = join(outside, "created-quiet.md");
        const off = begin({ command: `bun /x/cli.ts ${quiet}` });

        writeFileSync(quiet, "brand\nnew\n");

        expect(runDiffPost({ payload: off, config: plain }).files).not.toContain(quiet);

        const loud = join(outside, "created-loud.md");
        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            highlight: "none" as const,
            namedPathsShowCreated: true,
            showTempScratch: true,
        };
        const on = begin({ command: `bun /x/cli.ts ${loud}` }, diff);

        writeFileSync(loud, "brand\nnew\n");

        const decision = runDiffPost({ payload: on, config: { ...plain, diff } });

        expect(decision.message).toContain("Added");
        expect(decision.message).toContain("brand");
    });

    it("renders a file the command removes as Deleted, with its lines", () => {
        const doomed = join(outside, "doomed.md");

        writeFileSync(doomed, "gone\nsoon\n");

        const current = begin({ command: `bun /x/cli.ts ${doomed}` });

        rmSync(doomed);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("Deleted");
        expect(decision.message).toContain("gone");
    });

    it("stays silent when the named file did not change", () => {
        const current = begin({ command: `bun /x/cli.ts ${join(vault, "wrapup.md")}` });

        expect(runDiffPost({ payload: current, config: plain }).decision).toBe("silent");
    });

    it("stands down for a named file the harness already rendered", () => {
        const note = join(vault, "wrapup.md");
        const current = begin({ command: `bun /x/cli.ts ${note}`, nativeDiffFiles: [note] });

        writeFileSync(note, "alpha\nNATIVE-ALREADY\ncharlie\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("silent");
        expect(decision.reason).toContain("already rendered natively");
    });

    it("renders a file inside the cwd repository only once", () => {
        const tracked = join(repo, "kept.ts");
        const current = begin({ command: `bun /x/cli.ts ${tracked}` });

        writeFileSync(tracked, "alpha\nONCE-ONLY\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files.filter((path) => path === tracked)).toHaveLength(1);
        expect(decision.message?.match(/ONCE-ONLY/g)).toHaveLength(1);

        git(["checkout", "--", "kept.ts"]);
    });

    it("watchNamedPaths:false turns the pass off, and true is what turns it on", () => {
        const note = join(vault, "wrapup.md");
        const run = (watchNamedPaths: boolean, marker: string) => {
            const diff = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, watchNamedPaths };
            const current = begin({ command: `bun /x/cli.ts ${note}` }, diff);

            writeFileSync(note, `alpha\n${marker}\ncharlie\n`);

            return runDiffPost({ payload: current, config: { ...plain, diff } });
        };

        // The ON arm is the positive control: without it, a pass that never ran at all would
        // pass the OFF assertion.
        expect(run(true, "WATCHED").message).toContain("WATCHED");
        expect(run(false, "NOT-WATCHED").files).toEqual([]);
    });

    it("records an oversize named file as skipped instead of copying it", () => {
        const big = join(outside, "big.md");

        writeFileSync(big, "x".repeat(4096));

        const current = payload({ command: `tee ${big}` });

        calls += 1;
        current.toolUseId = `call-big-${calls}`;

        // Both caps: a clone is held to its own (2 MB by default), a copy to the named-path one.
        const result = capturePre(current, {
            ...DEFAULT_HOOKS_CONFIG.diff,
            maxNamedPathMB: 0.001,
            clone: { maxFileMB: 0.001 },
        });

        expect(result.named).toBe(0);
        expect(result.skipped.join(" ")).toContain("named-path cap");
    });

    it("never copies a named file under a cloud storage folder, also one reached through a symlink or ..", () => {
        // `~/Dropbox` is a symlink into `~/Library/CloudStorage`, and `statSync` and `copyFileSync` follow it, so the
        // spelling of the argument alone does not decide where the read lands.
        const cloudDir = join(outside, "Library", "CloudStorage", "Provider-work");
        const cloudNote = join(cloudDir, "note.md");
        const linked = join(outside, "provider-link");
        const linkedNote = join(linked, "note.md");
        const dotted = `${outside}/Library/Other/../CloudStorage/Provider-work/note.md`;
        const local = join(outside, "local.md");
        const localLink = join(outside, "local-link.md");

        mkdirSync(cloudDir, { recursive: true });
        mkdirSync(join(outside, "Library", "Other"), { recursive: true });
        writeFileSync(cloudNote, "alpha\n");
        writeFileSync(local, "alpha\n");
        symlinkSync(cloudDir, linked);
        symlinkSync(local, localLink);

        // A command that writes: an `ls` takes no copy at all since 2026-11-01, so it would prove nothing here.
        const current = payload({ command: `touch ${cloudNote} ${linkedNote} ${dotted} ${local} ${localLink}` });

        calls += 1;
        current.toolUseId = `call-cloud-${calls}`;

        try {
            const result = capturePre(current, DEFAULT_HOOKS_CONFIG.diff);
            const dir = join(callDir(current.harness, current.sessionId ?? "", current.toolUseId), "named");
            const skipped = result.skipped.join("\n");

            // The positive controls: a local file, and a symlink to it, are still copied.
            expect(result.named).toBe(2);
            expect(readdirSync(dir).sort()).toEqual(["1", "2"]);
            expect(skipped).toContain(`${cloudNote}: under a cloud storage folder`);
            expect(skipped).toContain(`${linkedNote}: under a cloud storage folder`);
            expect(skipped).toContain(`${dotted}: under a cloud storage folder`);
            expect(skipped).not.toContain(local);
        } finally {
            rmSync(linked, { force: true });
            rmSync(localLink, { force: true });
        }
    });

    it.skipIf(process.platform === "win32")(
        "follows a link inside a folder whose name holds a backslash, which is one folder on macOS and Linux",
        () => {
            // The walk split every component on both slashes, so `work\notes` became `work` and `notes`, the missing
            // `work` ended it, and a link from that folder into a cloud folder read as a local path.
            const folder = join(outside, "work\\notes");
            const cloudDir = join(outside, "Library", "CloudStorage", "Provider-slash");

            mkdirSync(folder, { recursive: true });
            mkdirSync(cloudDir, { recursive: true });
            writeFileSync(join(cloudDir, "note.md"), "alpha\n");
            writeFileSync(join(folder, "local.md"), "alpha\n");
            symlinkSync(cloudDir, join(folder, "provider"));

            try {
                expect(underCloudRoot(join(folder, "provider", "note.md"))).toBe(true);
                // The control: a local file in the same folder stays local.
                expect(underCloudRoot(join(folder, "local.md"))).toBe(false);
            } finally {
                rmSync(folder, { recursive: true, force: true });
            }
        }
    );

    // `isDatalessFile` is macOS only, so on Linux a sparse file is an ordinary file and is copied.
    it.skipIf(process.platform !== "darwin")(
        "never copies a named cloud placeholder, so a command that names one downloads nothing",
        () => {
            // A sparse file is the stand-in for a dataless placeholder: bytes, no blocks. A copy would read it, and on a
            // real placeholder that read downloads the file (Dropbox, 2026-11-01).
            const placeholder = join(outside, "placeholder.bin");
            const fd = openSync(placeholder, "w");

            ftruncateSync(fd, 8192);
            closeSync(fd);

            const local = join(outside, "local.md");

            writeFileSync(local, "alpha\n");
            expect(statSync(placeholder).blocks).toBe(0);

            const current = payload({ command: `touch ${placeholder} ${local}` });

            calls += 1;
            current.toolUseId = `call-placeholder-${calls}`;

            const result = capturePre(current, DEFAULT_HOOKS_CONFIG.diff);
            const copies = readdirSync(
                join(callDir(current.harness, current.sessionId ?? "", current.toolUseId), "named")
            );

            // The local file is the positive control: the pass ran and copies an ordinary file.
            expect(result.named).toBe(1);
            expect(copies).toEqual(["1"]);
            expect(result.skipped.join("\n")).toContain(`${placeholder}: 8192 bytes in 0 blocks, a cloud placeholder`);
        }
    );

    it("never makes a capture root of a repository inside a cloud storage folder", () => {
        const cloudRepo = join(outside, "Library", "Mobile Documents", "com~apple~CloudDocs", "repo");

        mkdirSync(cloudRepo, { recursive: true });
        spawnSync("git", ["-C", cloudRepo, "init", "-q"], { encoding: "utf8", env: process.env });
        writeFileSync(join(cloudRepo, "dirty.md"), "alpha\n");

        const current = payload({ cwd: cloudRepo, command: "true" });

        calls += 1;
        current.toolUseId = `call-cloud-root-${calls}`;

        const result = capturePre(current, DEFAULT_HOOKS_CONFIG.diff);

        expect(result.roots).toEqual([]);
        expect(result.skipped.join("\n")).toContain(`${cloudRepo}: under a cloud storage folder, not captured`);

        // Reached through a symlink, the folder is refused as the command names it, before `git` runs there.
        const linked = join(outside, "cloud-repo-link");

        symlinkSync(cloudRepo, linked);

        try {
            const viaLink = payload({ cwd: linked, command: "true" });

            calls += 1;
            viaLink.toolUseId = `call-cloud-root-${calls}`;

            const linkedResult = capturePre(viaLink, DEFAULT_HOOKS_CONFIG.diff);

            expect(linkedResult.roots).toEqual([]);
            expect(linkedResult.skipped.join("\n")).toContain(`${linked}: under a cloud storage folder, not captured`);
        } finally {
            rmSync(linked, { force: true });
        }
    });

    it("does not read a path out of a heredoc BODY", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`bun /x/cli.ts <<'EOF'\n- see ${note}\nEOF`, [vault])).not.toContain(note);
        expect(namedArguments(`bun /x/cli.ts <<'EOF'\nopen('${note}')\nEOF`, [vault])).not.toContain(note);
    });

    it("reads a quoted file out of a script an interpreter runs from a heredoc or -c/-e", () => {
        const note = join(vault, "wrapup.md");
        const missing = join(vault, "nope.md");

        // Observed 2026-10-20: `python3 - <<'EOF'` rewrote ~/.ssh/config and the hook named nothing.
        const heredoc = namedArguments(`python3 - <<'EOF'\np='${note}'\nq="${missing}"\nopen(p,'w')\nEOF`, [vault]);

        expect(heredoc).toEqual([note]);
        expect(namedArguments(`node -e 'require("fs").writeFileSync("${note}", "x")'`, [vault])).toEqual([note]);
        expect(namedArguments(`python3 -c "open('${note}','a')"`, [vault])).toEqual([note]);
        expect(namedArguments(`python3 - <<'EOF'\nopen(f'${vault}/{n}.md')\nEOF`, [vault])).toEqual([]);
    });

    it("a cd that may have failed keeps the folder the shell was in as a candidate; && proves it moved", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-cd-fallback-"));
        mkdirSync(join(root, "sub"));
        writeFileSync(join(root, "x.txt"), "");

        expect(namedArguments("cd ./missing || printf y > ./x.txt", [root])).toContain(join(root, "x.txt"));
        expect(namedArguments("cd ./missing; printf y > ./x.txt", [root])).toContain(join(root, "x.txt"));
        expect(namedArguments("cd ./sub && printf y > ./x.txt", [root])).not.toContain(join(root, "x.txt"));
    });

    it("reads a relative quoted file of a script against the folder the command runs in", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`python3 -c "open('wrapup.md','a')"`, [vault])).toEqual([note]);
        expect(namedArguments(`python3 - <<'EOF'\nprint('wrapup.md is long')\nEOF`, [vault])).toEqual([]);
    });

    it("keeps the last path in a quoted shell body", () => {
        const note = join(vault, "last.md");
        writeFileSync(note, "x");
        expect(namedArguments(`bash -c "sed -i '' s/a/b/ ${note}"`, [vault])).toContain(note);
        // Single quotes close the body the same way; a quote of the inner word stays its own.
        expect(namedArguments(`bash -c 'cat ${note}'`, [vault])).toContain(note);
        expect(namedArguments(`sh -c 'cat ${note} | wc -l'`, [vault])).toContain(note);
        expect(namedArguments(`bash -c 'cat "${note}"'`, [vault])).toContain(note);
    });

    it("reads a relative literal in the folder the command last cd-ed into, before the session folder", () => {
        const sub = join(vault, "relative-cd");
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, "wrapup.md"), "x\n");

        expect(namedArguments(`python3 -c "open('wrapup.md','a')"`, [vault, sub])).toEqual([join(sub, "wrapup.md")]);
    });

    it("reads a relative literal in the folder the command returned to, not the one it left", () => {
        const sub = join(vault, "relative-cd");
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, "wrapup.md"), "x\n");
        const command = `cd relative-cd && cd .. && python3 -c "open('wrapup.md','a')"`;

        expect(commandDirs(command, vault)).toEqual([vault, sub, vault]);
        const named = namedArguments(command, commandDirs(command, vault));
        expect(named).toContain(join(vault, "wrapup.md"));
        expect(named).not.toContain(join(sub, "wrapup.md"));
    });

    it("reads a double-quoted script as the interpreter gets it, with the shell's escapes decoded", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`python3 -c "open(\\"${note}\\",\\"a\\").write(\\"x\\")"`, [vault])).toEqual([note]);
    });

    it("keeps the other paths of a script when one literal cannot be stat'ed", () => {
        // `/…/wrapup.md/x` is ENOTDIR, which `throwIfNoEntry: false` does not cover; it threw out of the hook.
        const note = join(vault, "wrapup.md");
        const command = `python3 - <<'EOF'\nprint('${note}/x')\nopen('${note}','a')\nEOF`;

        expect(namedArguments(command, [vault])).toEqual([note]);
    });

    it("reads no script out of an interpreter example inside a data heredoc or a quoted string", () => {
        const note = join(vault, "wrapup.md");

        expect(
            namedArguments(`cat > n.md <<'SPEC'\nnode -e 'require("fs").writeFileSync("${note}", "x")'\nSPEC`, [])
        ).toEqual([]);
        expect(namedArguments(`cat > n.md <<'SPEC'\npython3 - <<'EOF'\nopen('${note}','a')\nEOF\nSPEC`, [])).toEqual(
            []
        );
        expect(namedArguments(`echo "run: node -e 'x(\\"${note}\\")'"`, [])).toEqual([]);
    });

    it("finds a quoted path, which the scanner blanks out of the token stream", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`bun /x/cli.ts log "${note}"`, [vault])).toContain(note);
    });

    it("finds a path that ends its statement, without the semicolon", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`sleep 1; perl -pi -e s/a/b/ ${note}; echo ok`, [vault])).toContain(note);
        expect(namedArguments(`cat "${note}";`, [vault])).toContain(note);
    });

    it.each([
        ["a URL", "curl https://example.com/a/b"],
        ["a variable", 'bun x "$HOME/note.md"'],
    ])("refuses %s", (_label, command) => {
        expect(namedArguments(command, [vault])).toEqual([]);
    });

    it("follows a variable the command set itself, as the start of a path", () => {
        const note = join(vault, "wrapup.md");

        expect(namedArguments(`V=${vault}; cat "$V/wrapup.md"`, [vault])).toContain(note);
        expect(namedArguments(`V=${vault}; cat \${V}/wrapup.md`, [vault])).toContain(note);
        // Single quotes do not expand, and a variable the command never set is the environment's.
        expect(namedArguments(`V=${vault}; cat '$V/wrapup.md'`, [vault])).toEqual([]);
        expect(namedArguments(`cat "$OTHER/wrapup.md"`, [vault])).toEqual([]);
    });

    it("scopes program folder operands to the element that owns the folder", () => {
        const main = join(vault, "element-main");
        const other = join(vault, "element-other");
        mkdirSync(join(main, "src"), { recursive: true });
        mkdirSync(join(other, "src"), { recursive: true });
        const sibling = join(other, "src", "only.ts");
        writeFileSync(sibling, "x");
        expect(namedArguments(`make -C ${other} noop && sed -i s/old/new/ src/only.ts`, [main, other])).not.toContain(
            sibling
        );
        expect(namedArguments(`make -C ${other} src/only.ts`, [main, other])).toContain(sibling);
    });

    it("reads the relative paths of a git -C element against its folder, not the session cwd", () => {
        const main = join(vault, "git-c-main");
        const other = join(vault, "git-c-other");

        for (const dir of [main, other]) {
            mkdirSync(join(dir, "src"), { recursive: true });
            writeFileSync(join(dir, "src", "a.ts"), "x");
        }

        const mine = join(other, "src", "a.ts");
        const theirs = join(main, "src", "a.ts");

        for (const command of [
            `W=${other}; git -C $W add src/a.ts`,
            `W=${other}; git -C "$W" add src/a.ts && git -C "$W" commit -m x`,
            `git -c core.quotepath=off -C ${other} add src/a.ts`,
            `git -C ${vault} -C git-c-other add src/a.ts`,
        ]) {
            const named = namedArguments(command, [main]);

            expect(named).toContain(mine);
            expect(named).not.toContain(theirs);
        }

        // A subcommand's -C is not git's: `git commit -C HEAD` reuses that commit's message.
        expect(namedArguments("git commit -C HEAD src/a.ts", [main])).toContain(theirs);

        // The mention parser reads tokens out of the text, and the named set joins both parsers.
        const mentioned = mentionsOf({ tool: "Bash", input: { command: `git -C ${other} add src/a.ts` }, cwd: main });

        expect(mentioned).toContain(mine);
        expect(mentioned).not.toContain(theirs);
        // The same token outside the git -C element keeps its session-folder reading.
        expect(
            mentionsOf({ tool: "Bash", input: { command: `cat src/a.ts && git -C ${other} add src/a.ts` }, cwd: main })
        ).toContain(theirs);
    });

    it("keeps a separator inside a quoted variable path as part of the path, never a cut-short sibling", () => {
        const cut = join(vault, "cut");

        writeFileSync(cut, "x");

        try {
            for (const name of ["cut;b", "cut&b", "cut(b)"]) {
                const path = join(vault, name);

                writeFileSync(path, "x");
                expect(namedArguments(`V=${vault}; sed -i '' s/x/y/ "$V/${name}"`, [vault])).toContain(path);
                expect(namedArguments(`V=${vault}; cat "$V/${name}"`, [vault])).toEqual([path]);
                rmSync(path, { force: true });
            }

            // Inside a longer quoted word the `$V` is not where the word starts, so nothing is read from it.
            expect(namedArguments(`V=${vault}; echo "see $V/cut;b"`, [vault])).toEqual([]);
            // The negative control: an unquoted `;` does end the word.
            expect(namedArguments(`V=${vault}; cat $V/cut;b`, [vault])).toEqual([cut]);
        } finally {
            rmSync(cut, { force: true });
        }
    });

    it("refuses a reference whose braces do not match, which the shell reads as a different path", () => {
        expect(namedArguments(`V=${vault}; cat "$V}/wrapup.md"`, [vault])).toEqual([]);
        expect(namedArguments(`V=${vault}; cat "\${V/wrapup.md"`, [vault])).toEqual([]);
    });

    it("never follows a variable whose value holds a space, which an unquoted use would split", () => {
        expect(namedArguments(`V="${vault}/a b"; cat $V/wrapup.md`, [vault])).toEqual([]);
        expect(namedArguments(`V="${vault}/a b"; cat "$V/wrapup.md"`, [vault])).toEqual([]);
    });

    it("reads a variable as the shell had it at each use, not as the command last set it", () => {
        const other = join(vault, "other");

        expect(namedArguments(`V=${vault}; cat "$V/a.md"; V=${other}; cat "$V/b.md"`, [vault])).toEqual([
            join(vault, "a.md"),
            join(other, "b.md"),
        ]);
        // A use before the assignment, and a reassignment the hook cannot read, name nothing.
        expect(namedArguments(`cat "$V/a.md"; V=${vault}`, [vault])).toEqual([]);
        expect(namedArguments(`V=${vault}; V=$(pwd); cat "$V/a.md"`, [vault])).toEqual([]);
        // `export` sets it for the rest of the command; a pipeline stage's assignment ends with the stage.
        expect(namedArguments(`export V=${vault}; cat "$V/a.md"`, [vault])).toEqual([join(vault, "a.md")]);
        expect(namedArguments(`V=${vault} | cat "$V/a.md"`, [vault])).toEqual([]);
    });

    it("never turns a command substitution into a path that exists", () => {
        // The scanner lifts `$( … )` into its own unit, so what is left of the token can
        // still look like a path. It must never resolve onto a real file.
        const found = namedArguments(`bun x $(cat which)/wrapup.md`, [vault]);

        expect(found).not.toContain(join(vault, "wrapup.md"));
        expect(found.filter((path) => existsSync(path))).toEqual([]);
    });
});

describe("two sessions sharing one repository", () => {
    // Three Claude sessions routinely write into one Obsidian vault. A file session B writes
    // during session A's command window is newer than A's stamp, so without a claim every
    // session prints every session's edits.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    // Every session NAMES the file, so each can attribute the change to itself and the claim
    // is what decides who prints it. An unnamed change with two sessions in flight is the
    // attribution case, covered in "a change another session made".
    const SHARED_WRITER = "bun run fmt shared.ts";
    let shared: string;

    beforeAll(() => {
        shared = join(repo, "shared.ts");
        writeFileSync(shared, "one\ntwo\nthree\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "shared"]);
    });

    afterAll(() => {
        for (const session of ["gt-diff-a", "gt-diff-b", "gt-diff-c"]) {
            rmSync(sessionDir("claude", session), { recursive: true, force: true });
        }
    });

    it("prints the change once, not once per session", () => {
        const a = begin({ sessionId: "gt-diff-a", command: SHARED_WRITER, toolUseId: "share-1" });
        const b = begin({ sessionId: "gt-diff-b", command: SHARED_WRITER, toolUseId: "share-1" });

        writeFileSync(shared, "one\nSHARED-ONCE\nthree\n");

        const first = runDiffPost({ payload: a, config: plain });
        const second = runDiffPost({ payload: b, config: plain });

        expect(first.files).toContain(shared);
        expect(first.message).toContain("SHARED-ONCE");
        expect(second.files).not.toContain(shared);
        expect(second.message ?? "").not.toContain("SHARED-ONCE");
    });

    it("prints the NEXT change to the same file again", () => {
        const c = begin({ sessionId: "gt-diff-c", command: SHARED_WRITER, toolUseId: "share-2" });

        writeFileSync(shared, "one\nSHARED-SECOND-EDIT\nthree\n");

        expect(runDiffPost({ payload: c, config: plain }).message).toContain("SHARED-SECOND-EDIT");
    });

    it("prints a later edit by the same session, then not the unchanged state again", () => {
        const again = begin({ sessionId: "gt-diff-c", command: SHARED_WRITER, toolUseId: "share-3" });

        writeFileSync(shared, "one\nSAME-SESSION-AGAIN\nthree\n");

        expect(runDiffPost({ payload: again, config: plain }).message).toContain("SAME-SESSION-AGAIN");

        const retry = begin({ sessionId: "gt-diff-c", command: SHARED_WRITER, toolUseId: "share-4" });

        // No further edit, so the mtime is older than this call's stamp. This is the `since`
        // filter, NOT the claim: the claim's own behaviour is pinned in "the render claim,
        // on its own", because an edit always moves the mtime and never repeats a key.
        expect(runDiffPost({ payload: retry, config: plain }).files).not.toContain(shared);
    });

    it("dedupeAcrossSessions:false lets both sessions print it", () => {
        const diff = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, dedupeAcrossSessions: false };
        const a = begin({ sessionId: "gt-diff-a", command: SHARED_WRITER, toolUseId: "loose-1" }, diff);
        const b = begin({ sessionId: "gt-diff-b", command: SHARED_WRITER, toolUseId: "loose-1" }, diff);

        writeFileSync(shared, "one\nBOTH-PRINT\nthree\n");

        expect(runDiffPost({ payload: a, config: { ...plain, diff } }).message).toContain("BOTH-PRINT");
        expect(runDiffPost({ payload: b, config: { ...plain, diff } }).message).toContain("BOTH-PRINT");

        git(["checkout", "--", "shared.ts"]);
    });
});

describe("a tree too dirty to capture whole", () => {
    // Measured 2026-09-21 on the Obsidian vault: 64 dirty entries, 43 MB, 8 MB cap, of which
    // three data files were 34 MB. The old all-or-nothing rule cost a 30 KB note its
    // before-state, and the post phase then printed the whole note as `Added` on every call.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let big: string;
    let small: string;

    beforeAll(() => {
        big = realpathSync(mkdtempSync(join(tmpdir(), "gt-bigtree-")));

        const run = (args: string[]) => spawnSync("git", ["-C", big, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(big, "seed.txt"), "seed\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        // One blob far over the budget, beside the small note that matters.
        writeFileSync(join(big, "blob.bin"), "x".repeat(400_000));
        small = join(big, "note.md");
        writeFileSync(small, "alpha\nbravo\ncharlie\n");
    });

    afterAll(() => {
        rmSync(big, { recursive: true, force: true });
    });

    it("still captures the small file, so its diff is a delta and not the whole file", () => {
        const diff = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, maxCaptureMB: 0.1 };
        const current = begin({ cwd: big, toolUseId: "bigtree-1" }, diff);

        writeFileSync(small, "alpha\nBRAVO-DELTA\ncharlie\n");

        const decision = runDiffPost({ payload: current, config: { ...plain, diff } });

        expect(decision.message).toContain("BRAVO-DELTA");
        expect(decision.message).toContain("Updated");
        expect(decision.message).not.toContain("Added");
        expect(decision.message).toContain("(+1 -1)");
    });

    it("never reports a file it could not capture as one the command created", () => {
        // Per-entry caps below even the small file, a clone's and a copy's, so nothing in this root has a
        // before-state. (The total cap would not do: it binds only real copies, and a clone writes no bytes.)
        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            highlight: "none" as const,
            maxCaptureFileMB: 0.000001,
            clone: { maxFileMB: 0.000001 },
        };
        const current = begin({ cwd: big, toolUseId: "bigtree-2" }, diff);

        writeFileSync(small, "alpha\nNOT-ADDED\ncharlie\n");

        const decision = runDiffPost({ payload: current, config: { ...plain, diff } });

        // No diff, since a whole-file `Added` would be a lie, but the file is NAMED.
        expect(decision.decision).toBe("noted");
        expect(decision.reason).toContain("no captured before-state");
        expect(decision.message).toContain("dirty file(s) changed with no captured before-state:");
        expect(decision.message).toContain("note.md");
    });

    it("gives a file past the file cap with no captured before-state no patch, and names it", () => {
        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            highlight: "none" as const,
            maxCaptureFileMB: 0.000001,
            clone: { maxFileMB: 0.000001 },
            maxFiles: 1,
            fullDiff: "path" as const,
        };
        const first = join(big, "a-first.txt");
        const run = (args: string[]) => spawnSync("git", ["-C", big, ...args], { encoding: "utf8", env: process.env });

        writeFileSync(first, "one\n");
        run(["add", "a-first.txt"]);
        run(["commit", "-qm", "first"]);
        // Dirty before the call, and over the capture budget: there is no before-state for it.
        writeFileSync(small, "alpha\nEARLIER-EDIT\ncharlie\n");

        // An editing command that names only the first file, so the root pass goes on past the cap.
        const current = begin({ cwd: big, toolUseId: "bigtree-overflow", command: "perl -pi -e 1 a-first.txt" }, diff);

        writeFileSync(first, "one\nFIRST-EDIT\n");
        writeFileSync(small, "alpha\nEARLIER-EDIT\nCALL-EDIT\n");

        const decision = runDiffPost({ payload: current, config: { ...plain, diff } });
        const fullDiff = decision.stats?.fullDiff;

        try {
            expect(decision.files).toEqual([first]);
            expect(decision.message).toContain("dirty file(s) changed with no captured before-state:");

            if (fullDiff) {
                expect(readFileSync(fullDiff, "utf8")).not.toContain("EARLIER-EDIT");
            }
        } finally {
            if (fullDiff) {
                rmSync(fullDiff, { force: true });
            }
        }
    });
});

describe("a path with a non-ASCII name", () => {
    // 🛑 git reports NFC, macOS tar stores NFD. Measured 2026-09-21 on a note in an accented
    // directory: `tar -xOf` with git's NFC name exits 1 with no output, with the NFD name it
    // returns all 54 KB. The before-state was therefore always missing, and every accented
    // note printed IN FULL as `Added` on every command, nine times on one file before it was
    // caught.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let accented: string;

    beforeAll(() => {
        mkdirSync(join(repo, "Ünïcöde"), { recursive: true });
        accented = join(repo, "Ünïcöde", "Ärchiv-Nöte.md");
        writeFileSync(accented, "alpha\nbravo\ncharlie\n");
    });

    it("keeps the before-state of an untracked file, so it is Updated and not re-Added", () => {
        const current = begin({ toolUseId: "accented-1" });

        writeFileSync(accented, "alpha\nBRAVO-DIACRITICS\ncharlie\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toContain(accented);
        expect(decision.message).toContain("BRAVO-DIACRITICS");
        expect(decision.message).toContain("Updated");
        expect(decision.message).not.toContain("Added");
        expect(decision.message).toContain("(+1 -1)");
    });

    it("extracts the same bytes the capture put in", () => {
        writeFileSync(accented, "one\ntwo\n");

        const current = begin({ toolUseId: "accented-2" });
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        writeFileSync(accented, "one\nTWO-CHANGED\n");

        const copy = beforeCopy({ dir, root: repo, absolute: accented });

        expect(copy).not.toBeNull();
        expect(readFileSync(copy as string, "utf8")).toBe("one\ntwo\n");
    });
});

describe("the capture budget sees what an entry really weighs", () => {
    // 🛑 A wholly-untracked DIRECTORY is ONE status entry and a whole tree on disk, and
    // `statSync` reports the inode. Measured 2026-09-21: an 11.2 MB untracked directory
    // weighed in at 704 bytes and sailed through a cap of eight million, which is how a
    // budgeted capture still wrote tens of megabytes per command.
    let tree: string;

    beforeAll(() => {
        tree = realpathSync(mkdtempSync(join(tmpdir(), "gt-budget-")));

        const run = (args: string[]) => spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(tree, "seed.txt"), "seed\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        // One untracked directory that is small by inode and large by contents.
        mkdirSync(join(tree, "bulk"), { recursive: true });
        writeFileSync(join(tree, "bulk", "big.bin"), "x".repeat(300_000));
        writeFileSync(join(tree, "note.md"), "alpha\nbravo\n");
    });

    afterAll(() => {
        rmSync(tree, { recursive: true, force: true });
    });

    // Each sets the clone cap too: on a volume that clones, the 0.1 MB copy cap alone takes nothing out.
    it("leaves a heavy untracked directory out and still captures the small file beside it", () => {
        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            highlight: "none" as const,
            maxCaptureFileMB: 0.1,
            clone: { maxFileMB: 0.1 },
        };
        const current = begin({ cwd: tree, toolUseId: "budget-1" }, diff);

        writeFileSync(join(tree, "note.md"), "alpha\nBRAVO-SMALL\n");

        const decision = runDiffPost({ payload: current, config: { ...DEFAULT_HOOKS_CONFIG, diff } });

        expect(decision.message).toContain("BRAVO-SMALL");
        expect(decision.message).toContain("Updated");
    });

    it("reports the heavy directory as left out rather than silently capturing it", () => {
        const diff = { ...DEFAULT_HOOKS_CONFIG.diff, maxCaptureFileMB: 0.1, clone: { maxFileMB: 0.1 } };
        const current = payload({ cwd: tree, toolUseId: "budget-2" });

        calls += 1;

        const result = capturePre(current, diff);

        expect(result.skipped.join(" ")).toContain("per-entry");
        expect(result.skipped.join(" ")).toContain("1 of 2 dirty entries left out");
    });

    // `isDatalessFile` is macOS only, so on Linux a sparse file is an ordinary file and goes into the capture.
    it.skipIf(process.platform !== "darwin")(
        "leaves dirty cloud placeholders out of the capture and names them, since a copy would read them and a read downloads them",
        () => {
            const placeholders = [1, 2, 3, 4, 5, 6].map((index) => join(tree, `placeholder-${index}.bin`));

            for (const placeholder of placeholders) {
                const fd = openSync(placeholder, "w");

                ftruncateSync(fd, 8192);
                closeSync(fd);
            }

            const current = payload({ cwd: tree, toolUseId: "budget-placeholder" });

            calls += 1;

            try {
                const result = capturePre(current, DEFAULT_HOOKS_CONFIG.diff);
                const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

                // The reason names the first five and counts the rest; the `.left` file has every one.
                expect(result.skipped.join(" ")).toContain(
                    "6 hold cloud placeholders a read would download (placeholder-1.bin, placeholder-2.bin, placeholder-3.bin, placeholder-4.bin, placeholder-5.bin and 1 more)"
                );
                expect(readFileSync(join(dir, "1.left"), "utf8")).toContain("placeholder-6.bin");

                for (const placeholder of placeholders) {
                    expect(existsSync(join(dir, "1", basename(placeholder)))).toBe(false);
                }

                // The control: the ordinary dirty file in the same root still goes into the capture.
                expect(existsSync(join(dir, "1", "note.md"))).toBe(true);
            } finally {
                for (const placeholder of placeholders) {
                    rmSync(placeholder, { force: true });
                }
            }
        }
    );

    it("does not blame the command for earlier edits to a large tracked file it left out", () => {
        const big = join(tree, "big.txt");
        const lines = Array.from({ length: 6000 }, (_, index) => `line ${index} ${"y".repeat(40)}`);

        writeFileSync(big, `${lines.join("\n")}\n`);
        spawnSync("git", ["-C", tree, "add", "big.txt"], { encoding: "utf8", env: process.env });
        spawnSync("git", ["-C", tree, "commit", "-qm", "big"], { encoding: "utf8", env: process.env });
        // An EARLIER command left it dirty; this is not the current command's change.
        writeFileSync(big, `EARLIER-EDIT\n${lines.join("\n")}\n`);

        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            highlight: "none" as const,
            maxCaptureFileMB: 0.1,
            clone: { maxFileMB: 0.1 },
        };
        const current = begin({ cwd: tree, toolUseId: "budget-4" }, diff);

        writeFileSync(big, `EARLIER-EDIT\n${lines.join("\n")}\nTHIS-COMMAND\n`);

        const decision = runDiffPost({ payload: current, config: { ...DEFAULT_HOOKS_CONFIG, diff } });

        expect(decision.message ?? "").not.toContain("EARLIER-EDIT");
        expect(decision.files).not.toContain(big);
        spawnSync("git", ["-C", tree, "checkout", "--", "big.txt"], { encoding: "utf8", env: process.env });
    });

    it("never archives an ignored file that sits inside an untracked directory", () => {
        mkdirSync(join(tree, "scratch"), { recursive: true });
        writeFileSync(join(tree, ".gitignore"), "*.env\n");
        writeFileSync(join(tree, "scratch", "draft.md"), "draft\n");
        writeFileSync(join(tree, "scratch", "secret.env"), "TOKEN=not-real\n");

        const current = payload({ cwd: tree, toolUseId: "budget-3" });

        calls += 1;
        capturePre(current, DEFAULT_HOOKS_CONFIG.diff);

        const call = callDir(current.harness, "gt-diff-test", "budget-3");

        expect(existsSync(join(call, "1", "scratch", "draft.md"))).toBe(true);
        expect(existsSync(join(call, "1", "scratch", "secret.env"))).toBe(false);
        rmSync(call, { recursive: true, force: true });
    });
});

describe("a deletion that was already there when the command began", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };

    it("is not reported again after a later command", () => {
        writeFileSync(join(repo, "old-gone.ts"), "old\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "old-gone"]);
        git(["rm", "-qf", "old-gone.ts"]);

        const current = begin();

        writeFileSync(join(repo, "kept.ts"), "alpha\nLATER-COMMAND\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("LATER-COMMAND");
        expect(decision.message).not.toContain("old-gone.ts");

        git(["reset", "-q", "--hard", "HEAD"]);
    });

    it("is still reported when this command made it", () => {
        writeFileSync(join(repo, "fresh-gone.ts"), "fresh\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "fresh-gone"]);

        const current = begin();

        git(["rm", "-qf", "fresh-gone.ts"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("Deleted");
        expect(decision.message).toContain("fresh-gone.ts");

        git(["reset", "-q", "--hard", "HEAD"]);
    });
});

describe("a path with glob characters", () => {
    it("gets its captured before-state back, so an existing file is not blamed on the command", () => {
        mkdirSync(join(repo, "app"), { recursive: true });
        writeFileSync(join(repo, "app/[id].ts"), "one\ntwo\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "bracket file"]);
        writeFileSync(join(repo, "app/[id].ts"), "one\nDIRTY-BEFORE\n");

        const current = begin();
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");
        const before = beforeCopy({ dir, root: repo, absolute: join(repo, "app/[id].ts") });

        expect(before).not.toBeNull();
        expect(readFileSync(before ?? "", "utf8")).toBe("one\nDIRTY-BEFORE\n");

        git(["reset", "-q", "--hard", "HEAD"]);
    });
});

describe("a capture directory another user could control", () => {
    it("is refused when a directory in its chain is a symlink", () => {
        const elsewhere = mkdtempSync(join(tmpdir(), "gt-capture-elsewhere-"));
        const planted = sessionDir("claude", "gt-diff-planted");

        mkdirSync(join(planted, ".."), { recursive: true });
        symlinkSync(elsewhere, planted);

        try {
            calls += 1;

            const result = capturePre(payload({ sessionId: "gt-diff-planted" }), DEFAULT_HOOKS_CONFIG.diff);

            expect(result.skipped.join("\n")).toContain("is not a plain directory");
            expect(existsSync(join(elsewhere, "diff", `call-${calls}`, "stamp"))).toBe(false);
        } finally {
            rmSync(planted, { force: true });
            rmSync(elsewhere, { recursive: true, force: true });
        }
    });
});

describe("a dirty submodule", () => {
    let outer: string;
    let inner: string;

    beforeAll(() => {
        inner = realpathSync(mkdtempSync(join(tmpdir(), "gt-sub-inner-")));
        outer = realpathSync(mkdtempSync(join(tmpdir(), "gt-sub-outer-")));

        const run = (dir: string, args: string[]) =>
            spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: process.env });

        for (const dir of [inner, outer]) {
            run(dir, ["init", "-q"]);
            run(dir, ["config", "user.email", "probe@local"]);
            run(dir, ["config", "user.name", "probe"]);
            writeFileSync(join(dir, "seed.txt"), "seed\n");
            run(dir, ["add", "-A"]);
            run(dir, ["commit", "-qm", "init"]);
        }

        run(outer, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "child"]);
        run(outer, ["commit", "-qm", "child"]);
        writeFileSync(join(outer, "child", "scratch.txt"), "inside the submodule\n");
        writeFileSync(join(outer, "seed.txt"), "seed\nedited\n");
    });

    afterAll(() => {
        rmSync(outer, { recursive: true, force: true });
        rmSync(inner, { recursive: true, force: true });
    });

    it("is never archived as a directory, while the dirty file beside it still is", () => {
        const current = begin({ cwd: outer, toolUseId: `submodule-${calls}` });
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");
        const listing = readdirSync(join(dir, "1"));

        // The precondition, asserted rather than assumed: git reports `child` as a dirty submodule.
        const status = spawnSync("git", ["-C", outer, "status", "--porcelain=v2"], {
            encoding: "utf8",
            env: process.env,
        });

        expect(status.stdout).toMatch(/^1 \S+ S\S* .* child$/m);
        expect(listing).toContain("seed.txt");
        expect(listing).not.toContain("child");
    });
});

describe("the before-state: clones of the dirty files, and none for a command that only reads", () => {
    // Measured 2026-11-01: every Bash call wrote a `tar` of every dirty file (about 770 KB in this
    // checkout) and a copy of every file it named, `ls` and `tail` included. A command that only reads
    // changes nothing the post phase shows, and an APFS clone of a file moves no bytes at all.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0, showTempScratch: true },
    };
    const CLONE_ONLY = constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL;
    type CopyFile = (source: string, destination: string, mode: number) => void;
    let tree: string;
    let outside: string;
    let turn = 0;
    // Whether this volume clones at all (APFS yes; ext4 on the CI runner no). The assertions that need a real
    // clone run only where one can be made; everywhere else the capture copies, and that path is tested too.
    let canClone = false;
    const cannotClone: CopyFile = () => {
        throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
    };

    const run = (args: string[]) => spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", env: process.env });

    /** One pre phase in `tree`, with `copyFile` standing in for the clone primitive when given. */
    function pre(command: string, options: { copyFile?: CopyFile; diff?: DiffConfig } = {}) {
        turn += 1;
        calls += 1;

        const current = payload({ cwd: tree, command, toolUseId: `clone-${turn}` });
        const result = capturePre(current, options.diff ?? plain.diff, { copyFile: options.copyFile });
        const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");

        return { current, result, dir };
    }

    beforeAll(() => {
        tree = realpathSync(mkdtempSync(join(tmpdir(), "gt-clone-")));
        outside = realpathSync(mkdtempSync(join(tmpdir(), "gt-clone-outside-")));
        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(tree, "tracked.ts"), "one\ntwo\nthree\n");
        writeFileSync(join(tree, "staged-gone.ts"), "gone\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);
        writeFileSync(join(outside, "clone-probe"), "probe\n");

        try {
            copyFileSync(join(outside, "clone-probe"), join(outside, "clone-probe.clone"), CLONE_ONLY);
            canClone = true;
        } catch {
            canClone = false;
        }
    });

    beforeEach(() => {
        run(["reset", "-q", "--hard", "HEAD"]);
        run(["clean", "-qfdx"]);
        // Dirty before every command: what the pre phase has to keep a before-state of.
        writeFileSync(join(tree, "tracked.ts"), "one\nDIRTY\nthree\n");
        writeFileSync(join(outside, "named.log"), "first\nsecond\n");
    });

    afterAll(() => {
        rmSync(tree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    });

    it("takes no tar, no clone tree and no named copy for ls, tail or rg", () => {
        for (const command of ["ls", `tail -n 5 ${join(outside, "named.log")}`, "rg x tracked.ts"]) {
            const copies: string[] = [];
            const { dir } = pre(command, {
                copyFile: (source) => {
                    copies.push(source);
                    throw new Error("a reading command must not copy anything");
                },
            });

            // Everything the post phase reads stays: the root, the start, what the call names, the HEAD.
            for (const kept of ["roots.txt", "stamp", "started-ms", "named.txt", "heads.txt", "call.json"]) {
                expect(existsSync(join(dir, kept))).toBe(true);
            }

            expect(
                readdirSync(dir).filter((name) => name === "1" || name.endsWith(".tar") || name === "named")
            ).toEqual([]);
            expect(copies).toEqual([]);
        }
    });

    it("keeps the post phase of a reading command exactly as it was", () => {
        // A deletion already in `git status`, a dirty file and a named log that ANOTHER writer changes
        // while the command runs. Pinned on the tar code (2026-11-01): silent, both changes another
        // writer's, the deletion counted as already gone.
        run(["rm", "-q", "staged-gone.ts"]);

        const log = join(outside, "named.log");
        const { current } = pre(`tail -n 5 ${log}`);

        writeFileSync(join(tree, "tracked.ts"), "one\nOTHER-WRITER\nthree\n");
        writeFileSync(log, "first\nsecond\nthird\n");
        utimesSync(log, new Date(), new Date(Date.now() + 5_000));

        const decision = runDiffPost({ payload: current, config: plain, record: () => {} });

        expect(decision).toEqual({
            decision: "silent",
            reason: "nothing left to print: 1 deletion(s) already gone before this command began; 2 changed by another writer, not this session",
            files: [],
            others: [join(tree, "tracked.ts"), log],
            declined: { [join(tree, "tracked.ts")]: "read-only", [log]: "read-only" },
        });
    });

    it("a read walks untracked paths only after the call and still sees a concurrent creation", async () => {
        const before = await withSpawnCounter(async () => pre("ls"));
        const created = join(tree, "other-writer.md");
        writeFileSync(created, "new\n");
        const after = await withSpawnCounter(async () =>
            runDiffPost({ payload: before.result.current, config: plain, record: () => {} })
        );
        const statuses = [...before.spawns, ...after.spawns].filter(({ cmd }) => cmd.includes("--porcelain=v2"));
        expect(statuses.map(({ cmd }) => cmd.includes("--untracked-files=no"))).toEqual([true, false]);
        expect(after.result.others).toContain(created);
    });

    it("holds each dirty file as a 0600 clone in a 0700 tree, made with the clone-only flag", () => {
        mkdirSync(join(tree, "fresh"), { recursive: true });
        writeFileSync(join(tree, "fresh", "deep.ts"), "deep\n");

        const named = join(outside, "named.log");
        const seen: Array<{ source: string; mode: number }> = [];
        const { dir, result } = pre(`bun /x/edit.ts ${named}`, {
            copyFile: (source, destination, mode) => {
                seen.push({ source, mode });
                copyFileSync(source, destination, mode);
            },
        });

        expect(result.captured).toBe(2);
        expect(existsSync(join(dir, "1.tar"))).toBe(false);
        expect(statSync(join(dir, "1")).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, "1", "fresh")).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, "1", "tracked.ts")).mode & 0o777).toBe(0o600);
        expect(readFileSync(join(dir, "1", "tracked.ts"), "utf8")).toBe("one\nDIRTY\nthree\n");
        expect(readFileSync(join(dir, "1", "fresh", "deep.ts"), "utf8")).toBe("deep\n");
        expect(statSync(join(dir, "named", "1")).mode & 0o777).toBe(0o600);
        expect(seen.map((call) => call.source).sort()).toEqual(
            [join(tree, "fresh", "deep.ts"), join(tree, "tracked.ts"), named].sort()
        );
        expect(seen.every((call) => call.mode === CLONE_ONLY)).toBe(true);
    });

    it("diffs an edit made IN PLACE against the clone, which kept the old blocks", () => {
        const { current } = pre("bun /x/edit.ts");
        const fd = openSync(join(tree, "tracked.ts"), "r+");

        // Same inode, same length: the bytes change under the clone.
        writeSync(fd, "one\nIN-PLC\nthree\n", 0);
        closeSync(fd);

        const decision = runDiffPost({ payload: current, config: plain, record: () => {} });

        expect(decision.message).toContain("IN-PLC");
        expect(decision.message).toContain("Updated");
        expect(decision.message).toContain("(+1 -1)");
    });

    it("diffs a rewrite through a rename, a deletion and a creation", () => {
        const { current } = pre("bun /x/edit.ts");

        writeFileSync(join(tree, "tracked.ts.tmp"), "one\nRENAMED-IN\nthree\n");
        renameSync(join(tree, "tracked.ts.tmp"), join(tree, "tracked.ts"));
        rmSync(join(tree, "staged-gone.ts"));
        writeFileSync(join(tree, "created.ts"), "brand new\n");

        const decision = runDiffPost({ payload: current, config: plain, record: () => {} });
        const message = decision.message ?? "";

        expect(message).toContain("RENAMED-IN");
        expect(message).not.toContain("+one");
        expect(message).toMatch(/Deleted.*staged-gone\.ts/);
        expect(message).toMatch(/Added.*created\.ts/);
    });

    it("diffs a file inside a wholly untracked directory, and a name git would C-quote", () => {
        const quoted = 'quo"te\ttab é.txt';

        mkdirSync(join(tree, "fresh"), { recursive: true });
        writeFileSync(join(tree, "fresh", "deep.ts"), "deep\none\n");
        writeFileSync(join(tree, quoted), "alpha\nbravo\n");

        const { current, dir } = pre("bun /x/edit.ts");

        expect(existsSync(join(dir, "1", quoted))).toBe(true);
        writeFileSync(join(tree, "fresh", "deep.ts"), "deep\nDEEP-EDIT\n");
        writeFileSync(join(tree, quoted), "alpha\nQUOTED-EDIT\n");

        const decision = runDiffPost({ payload: current, config: plain, record: () => {} });

        expect(decision.files).toEqual(expect.arrayContaining([join(tree, "fresh", "deep.ts"), join(tree, quoted)]));
        expect(decision.message).toContain("DEEP-EDIT");
        expect(decision.message).toContain("QUOTED-EDIT");
        expect(decision.message).not.toContain("Added");
    });

    it("stores a symlink as a link, never the file it points to", () => {
        const secret = join(outside, "not-in-the-repo.txt");

        writeFileSync(secret, "outside the repository\n");
        symlinkSync(secret, join(tree, "link.txt"));

        const { current, dir } = pre("bun /x/edit.ts");
        const stored = join(dir, "1", "link.txt");

        expect(lstatSync(stored).isSymbolicLink()).toBe(true);
        expect(readlinkSync(stored)).toBe(secret);

        // The post phase stats through a link, so the new target is fresh, as one the command wrote.
        writeFileSync(join(outside, "elsewhere.txt"), "the new target\n");
        rmSync(join(tree, "link.txt"));
        symlinkSync(join(outside, "elsewhere.txt"), join(tree, "link.txt"));

        const message = stripAnsi(runDiffPost({ payload: current, config: plain, record: () => {} }).message ?? "");

        // The link's target changed, and the diff says so: the before-state is the old link, not a file.
        expect(message).toContain("Updated link.txt (+1 -1)");
        expect(message).toContain(`-${secret}`);
        expect(message).toContain(`+${join(outside, "elsewhere.txt")}`);
    });

    it("reads a captured symlink's old target by its text when it masks the patch, so a key outside hides nothing", () => {
        // `gitPatch` read the head of each side to find a private key, and it opened the captured link: the old target,
        // a key file outside the repository, was read, and the link's own text change was withheld as a key's rows.
        const key = join(outside, "id_outside");

        writeFileSync(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key\n-----END OPENSSH PRIVATE KEY-----\n");
        symlinkSync(key, join(tree, "key-link"));

        const { current } = pre("bun /x/edit.ts");

        writeFileSync(join(outside, "plain-target.txt"), "plain\n");
        rmSync(join(tree, "key-link"));
        symlinkSync(join(outside, "plain-target.txt"), join(tree, "key-link"));

        const message = stripAnsi(runDiffPost({ payload: current, config: plain, record: () => {} }).message ?? "");

        expect(message).toContain("Updated key-link (+1 -1)");
        expect(message).toContain(`-${key}`);
        expect(message).toContain(`+${join(outside, "plain-target.txt")}`);
        expect(message).not.toContain("[redacted]");
    });

    it("names a symlink past maxFiles that the call retargeted, though both targets hold the same bytes", () => {
        // 🛑 The overflow's unchanged check followed both links: it read files outside the repository, called a
        // retarget to an identical file no change, and a pair of links to FIFOs blocked the hook in the read.
        const first = join(outside, "same-first.txt");
        const second = join(outside, "same-second.txt");
        const link = join(tree, "z-link.txt");
        let path = "";

        writeFileSync(first, "the same bytes\n");
        symlinkSync(first, link);

        // An editing command: past maxFiles the post phase reads on only for the change log of one.
        const { current, dir } = pre("perl -pi -e 's/DIRTY/EDITED/' tracked.ts");

        try {
            // `tracked.ts` sorts first and takes the one rendered block, so the link falls past maxFiles.
            writeFileSync(join(tree, "tracked.ts"), "one\nEDITED\nthree\n");
            writeFileSync(second, "the same bytes\n");
            rmSync(link);
            symlinkSync(second, link);

            // The positive control: read through the links, the captured copy and the live link agree.
            expect(readFileSync(join(dir, "1", "z-link.txt")).equals(readFileSync(link))).toBe(true);

            const decision = runDiffPost({
                payload: current,
                config: { ...plain, diff: { ...plain.diff, maxFiles: 1, fullDiff: "path" } },
                record: () => {},
            });
            path = decision.stats?.fullDiff ?? "";

            expect(decision.files).toEqual([join(tree, "tracked.ts")]);
            expect(decision.message).toContain("1 more changed file(s) past diff.maxFiles 1");

            const text = readFileSync(path, "utf8");

            expect(text).toContain(`-${first}`);
            expect(text).toContain(`+${second}`);
        } finally {
            for (const file of [first, second, path].filter(Boolean)) {
                rmSync(file, { force: true });
            }
        }
    });

    it("gives the change log a captured symlink's text as its before-state, never the file it points to", () => {
        // `capturedBefores` read a captured link through `readCapped`, which follows it: an absolute link put a
        // private file from outside the repository into the change log, and a relative one read the capture's own
        // copy of its target. git stores a link as its text, so that is the before-state.
        const secret = join(outside, "private.txt");

        writeFileSync(secret, "a private file outside the repository\n");
        symlinkSync(secret, join(tree, "absolute.txt"));
        symlinkSync("tracked.ts", join(tree, "relative.txt"));

        const { dir } = pre("bun /x/edit.ts");
        const edits = ["absolute.txt", "relative.txt"].map((name) => ({
            path: join(tree, name),
            before: beforeCopy({ dir, root: tree, absolute: join(tree, name) }),
            deleted: false,
        }));

        expect(edits.map((edit) => edit.before === null)).toEqual([false, false]);
        expect(capturedBefores(edits).map((bytes) => bytes.after?.toString("utf8"))).toEqual([secret, "tracked.ts"]);

        // The after side too: a repository entry is its link text, so a retargeted link never logs the file it now
        // points to. A path the command only named follows its link, as its copy did.
        const after = (path: string, inRepository: boolean) =>
            capturedAfter({ path, before: null, deleted: false, inRepository }).after?.toString("utf8");

        expect(after(join(tree, "absolute.txt"), true)).toBe(secret);
        expect(after(join(tree, "relative.txt"), true)).toBe("tracked.ts");
        expect(after(join(tree, "absolute.txt"), false)).toBe("a private file outside the repository\n");
        expect(capturedAfter({ path: join(tree, "absolute.txt"), before: null, deleted: true })).toEqual({});
    });

    it("a deleted symlink's capture does not cost the deleted files after it their renames", () => {
        // `hash-object` follows a link, and a captured relative link dangles in the capture folder: the run ended
        // at it, so every deleted file listed after it printed as a whole deletion instead of a move.
        writeFileSync(join(tree, "moved-src.ts"), "a body that moves\n");
        symlinkSync("../nowhere.txt", join(tree, "gone-link.txt"));

        const { dir } = pre("bun /x/edit.ts");

        renameSync(join(tree, "moved-src.ts"), join(tree, "moved-dst.ts"));
        rmSync(join(tree, "gone-link.txt"));

        const pairs = renamesIn({
            root: tree,
            base: "HEAD",
            files: [
                { path: join(tree, "gone-link.txt"), root: tree, deleted: true, untracked: true },
                { path: join(tree, "moved-src.ts"), root: tree, deleted: true, untracked: true },
                { path: join(tree, "moved-dst.ts"), root: tree, deleted: false, untracked: true },
            ],
            entries: statusEntries(tree),
            beforeOf: beforeCopier({ dir, root: tree }),
        });

        expect(pairs).toEqual([{ from: join(tree, "moved-src.ts"), to: join(tree, "moved-dst.ts") }]);
    });

    it("leaves out only the files of a nested repository that do not fit, so a file created there reads as created", () => {
        // A nested repository is one `nested/` entry. When one of its files could be neither cloned nor copied, the
        // whole entry was refused while its clones stayed, and `nested/` went into `.left`: a file the command
        // then created there matched it and was never shown.
        const nested = join(tree, "nested");

        spawnSync("git", ["init", "-q", nested], { encoding: "utf8", env: process.env });
        writeFileSync(join(nested, "kept.ts"), "kept\n");
        writeFileSync(join(nested, "refused.bin"), "refused\n");

        try {
            // No copy budget, and this one file will not clone, so it is declined; every other file clones.
            const { dir } = pre("bun /x/edit.ts", {
                diff: { ...plain.diff, maxCaptureFileMB: 0 },
                copyFile: (source, destination, mode) => {
                    if (source.endsWith("refused.bin")) {
                        cannotClone(source, destination, mode);
                    }

                    copyFileSync(source, destination);
                },
            });
            const left = readFileSync(join(dir, "1.left"), "utf8").split("\n").filter(Boolean);
            const kept = beforeCopy({ dir, root: tree, absolute: join(nested, "kept.ts") });

            expect(left).toContain("nested/refused.bin");
            expect(left).not.toContain("nested/");
            expect(leftOutOfCapture({ dir, root: tree, absolute: join(nested, "refused.bin") })).toBe(true);
            expect(leftOutOfCapture({ dir, root: tree, absolute: join(nested, "fresh.ts") })).toBe(false);
            expect(kept === null ? null : readFileSync(kept, "utf8")).toBe("kept\n");
        } finally {
            rmSync(nested, { recursive: true, force: true });
        }
    });

    it("never clones or copies a dirty file below a cloud storage folder, nor a nested repository that holds one", () => {
        // A repository at home holds `~/Library/CloudStorage/<provider>`. Its root passed the cloud check, and its dirty
        // entries below that folder were cloned or copied, while the named-path pass refused the same file.
        const cloudNote = join("Library", "CloudStorage", "Provider-home", "note.md");
        const nested = join(tree, "nested");

        mkdirSync(join(tree, dirname(cloudNote)), { recursive: true });
        writeFileSync(join(tree, cloudNote), "alpha\n");
        spawnSync("git", ["init", "-q", nested], { encoding: "utf8", env: process.env });
        mkdirSync(join(nested, "Library", "CloudStorage", "Provider-nested"), { recursive: true });
        writeFileSync(join(nested, "Library", "CloudStorage", "Provider-nested", "note.md"), "alpha\n");
        writeFileSync(join(nested, "kept.ts"), "kept\n");

        // `git clean -fdx` in `beforeEach` keeps a nested repository, so this one is removed here.
        try {
            const sources: string[] = [];
            const { dir, result } = pre("bun /x/edit.ts", {
                copyFile: (source, destination, mode) => {
                    sources.push(source);
                    copyFileSync(source, destination, mode);
                },
            });
            const left = readFileSync(join(dir, "1.left"), "utf8").split("\n").filter(Boolean);
            const skipped = result.skipped.join("\n");

            expect(sources.filter((source) => source.includes("CloudStorage"))).toEqual([]);
            expect(left).toEqual(expect.arrayContaining([cloudNote, "nested/"]));
            expect(skipped).toContain("2 under a cloud storage folder, where a read can download them (");
            expect(skipped).toContain(cloudNote);
            expect(existsSync(join(dir, "1", cloudNote))).toBe(false);
            expect(existsSync(join(dir, "1", "nested"))).toBe(false);
            // The control: the ordinary dirty file beside them is still captured.
            expect(sources).toContain(join(tree, "tracked.ts"));
            expect(readFileSync(join(dir, "1", "tracked.ts"), "utf8")).toBe("one\nDIRTY\nthree\n");
        } finally {
            rmSync(nested, { recursive: true, force: true });
            rmSync(join(tree, "Library"), { recursive: true, force: true });
        }
    });

    it("copies when the volume cannot clone, inside the byte caps a copy still needs", () => {
        writeFileSync(join(tree, "small.ts"), "s\n");
        writeFileSync(join(tree, "large.ts"), `${"l".repeat(3_000)}\n`);

        // 2 KB in total: room for the two small files, not for the large one.
        const diff = { ...plain.diff, maxCaptureMB: 0.002 };
        const copied = pre("bun /x/edit.ts", { copyFile: cannotClone, diff });

        expect(lstatSync(join(copied.dir, "1", "small.ts")).isFile()).toBe(true);
        expect(readFileSync(join(copied.dir, "1", "tracked.ts"), "utf8")).toBe("one\nDIRTY\nthree\n");
        expect(statSync(join(copied.dir, "1", "tracked.ts")).mode & 0o777).toBe(0o600);
        expect(existsSync(join(copied.dir, "1", "large.ts"))).toBe(false);
        expect(readFileSync(join(copied.dir, "1.left"), "utf8")).toBe("large.ts\n");
        expect(copied.result.skipped.join(" ")).toContain("1 of 3 dirty entries left out");

        writeFileSync(join(tree, "tracked.ts"), "one\nAFTER-A-COPY\nthree\n");
        expect(runDiffPost({ payload: copied.current, config: plain, record: () => {} }).message).toContain("(+1 -1)");

        // The same caps with a working clone: a clone writes no bytes, so the total cap does not apply.
        if (!canClone) {
            return;
        }

        writeFileSync(join(tree, "tracked.ts"), "one\nDIRTY\nthree\n");

        const cloned = pre("bun /x/edit.ts", { copyFile: (s, d, m) => copyFileSync(s, d, m), diff });

        expect(readFileSync(join(cloned.dir, "1", "large.ts"), "utf8")).toBe(`${"l".repeat(3_000)}\n`);
        expect(existsSync(join(cloned.dir, "1.left"))).toBe(false);
    });

    it("clones a dirty file up to diff.clone.maxFileMB, and copies one only within the copy cap", () => {
        // 300 KB: over the 0.256 MB a real copy may take, under the 2 MB a clone may. A clone moves no bytes,
        // so its cap is set by what the post phase can still diff and log (see `clone` in config.ts).
        const mid = `${"m".repeat(300_000)}\n`;

        writeFileSync(join(tree, "mid.ts"), mid);

        const copied = pre("bun /x/edit.ts", { copyFile: cannotClone });

        expect(existsSync(join(copied.dir, "1", "mid.ts"))).toBe(false);
        expect(readFileSync(join(copied.dir, "1.left"), "utf8")).toBe("mid.ts\n");

        if (!canClone) {
            return;
        }

        const cloned = pre("bun /x/edit.ts");

        expect(readFileSync(join(cloned.dir, "1", "mid.ts"), "utf8")).toBe(mid);
        expect(existsSync(join(cloned.dir, "1.left"))).toBe(false);

        const capped = pre("bun /x/edit.ts", { diff: { ...plain.diff, clone: { maxFileMB: 0.1 } } });

        expect(readFileSync(join(capped.dir, "1.left"), "utf8")).toBe("mid.ts\n");
    });

    it("clones a named file up to the clone cap, and copies one only within diff.maxNamedPathMB", () => {
        const named = join(outside, "named.log");
        const diff = { ...plain.diff, maxNamedPathMB: 0.000_01 };
        const copied = pre(`bun /x/edit.ts ${named}`, { copyFile: cannotClone, diff });

        expect(existsSync(join(copied.dir, "named", "1"))).toBe(false);
        expect(copied.result.skipped.join("\n")).toContain(`${named}: 13 bytes, this volume cannot clone it`);

        if (!canClone) {
            return;
        }

        const cloned = pre(`bun /x/edit.ts ${named}`, { diff });

        expect(readFileSync(join(cloned.dir, "named", "1"), "utf8")).toBe("first\nsecond\n");
        expect(cloned.result.skipped).toEqual([]);
    });

    it("never reads a file a clone refused as dataless, so a placeholder the size check missed is not downloaded", () => {
        // `clonefile(2)` answers EDEADLK for a dataless file it would have to materialize. A copy would read
        // it, and that read is the download.
        const reads: string[] = [];
        const { dir, result } = pre("bun /x/edit.ts", {
            copyFile: (source) => {
                reads.push(source);
                throw Object.assign(new Error("resource deadlock avoided"), { code: "EDEADLK" });
            },
        });

        expect(reads).toEqual([join(tree, "tracked.ts")]);
        expect(existsSync(join(dir, "1", "tracked.ts"))).toBe(false);
        expect(readFileSync(join(dir, "1.left"), "utf8")).toBe("tracked.ts\n");
        expect(result.skipped.join(" ")).toContain("1 could not be cloned or copied");
    });

    it("copies a write-protected file instead of cloning it, so the capture can still be removed", () => {
        // A clone carries the source's flags: a Finder-locked (uchg) file cloned into the capture could
        // never be deleted again. Such a file fails `access(W_OK)`, and so does a mode 0444 one.
        writeFileSync(join(tree, "locked.ts"), "locked\n");
        chmodSync(join(tree, "locked.ts"), 0o444);

        const cloned: string[] = [];
        const { dir } = pre("bun /x/edit.ts", {
            copyFile: (source, destination, mode) => {
                cloned.push(source);
                copyFileSync(source, destination, mode);
            },
        });

        expect(cloned).not.toContain(join(tree, "locked.ts"));
        expect(cloned).toContain(join(tree, "tracked.ts"));
        expect(readFileSync(join(dir, "1", "locked.ts"), "utf8")).toBe("locked\n");
        expect(statSync(join(dir, "1", "locked.ts")).mode & 0o777).toBe(0o600);
        chmodSync(join(tree, "locked.ts"), 0o644);
    });

    it("still reads a capture an older hook wrote as a tar", () => {
        // A background call captured before the upgrade is diffed after it, when its task ends.
        const { current, dir } = pre("bun /x/edit.ts");

        rmSync(join(dir, "1"), { recursive: true, force: true });
        spawnSync("tar", ["-C", tree, "-cf", join(dir, "1.tar"), "--", "tracked.ts"], { env: process.env });
        writeFileSync(join(tree, "tracked.ts"), "one\nAFTER-THE-UPGRADE\nthree\n");

        const copy = beforeCopy({ dir, root: tree, absolute: join(tree, "tracked.ts") });

        expect(readFileSync(copy ?? "", "utf8")).toBe("one\nDIRTY\nthree\n");
        expect(runDiffPost({ payload: current, config: plain, record: () => {} }).message).toContain("(+1 -1)");
    });
});

describe("what KIND of change it is", () => {
    // A jest run redirected into a scratch log, truncated by the next run, rendered as 27
    // lines of stack trace. A formatter pass renders as a wall of lines that say what they
    // said before. Neither is a change anyone asked to see.
    const cases: [string, string, DiffCategory][] = [
        ["a scratch log", "/tmp/z1.log", "log"],
        ["a log by extension", "/repo/run.out", "log"],
        ["a file in a logs directory", "/repo/logs/today.txt", "log"],
        ["a lockfile", "/repo/bun.lock", "generated"],
        ["a snapshot", "/repo/__snapshots__/a.snap", "generated"],
        ["a build artifact", "/repo/dist/index.js", "generated"],
        ["a junit report", "/repo/junit.xml", "generated"],
        ["plain source", "/repo/src/index.ts", "source"],
        ["a logger module is NOT a log", "/repo/src/logger/logs.ts", "source"],
    ];

    it.each(cases)("calls %s %s", (_label, path, expected) => {
        expect(classifyChange({ path, patch: "@@ -1 +1 @@\n-one\n+two\n" })).toBe(expected);
    });

    it("calls a reindentation formatting, and a real edit source", () => {
        const reindented = "@@ -1,2 +1,2 @@\n-  const a = 1;\n-\tconst b = 2;\n+    const a = 1;\n+    const b = 2;\n";
        const reordered =
            "@@ -1,2 +1,2 @@\n-import b from 'b';\n-import a from 'a';\n+import a from 'a';\n+import b from 'b';\n";
        const real = "@@ -1,2 +1,2 @@\n-const a = 1;\n-const b = 2;\n+const a = 1;\n+const b = 99;\n";

        expect(classifyChange({ path: "/repo/src/x.ts", patch: reindented })).toBe("formatting");
        expect(classifyChange({ path: "/repo/src/x.ts", patch: reordered })).toBe("formatting");
        expect(classifyChange({ path: "/repo/src/x.ts", patch: real })).toBe("source");
    });

    it("tests the directories below the repository root, never the root's own ancestors", () => {
        const patch = "@@ -1 +1 @@\n-one\n+two\n";

        expect(classifyChange({ path: "/home/u/build/app/src/x.ts", patch, root: "/home/u/build/app" })).toBe("source");
        expect(classifyChange({ path: "/home/u/dev/logs/tool/src/x.ts", patch, root: "/home/u/dev/logs/tool" })).toBe(
            "source"
        );
        expect(classifyChange({ path: "/home/u/build/app/dist/x.js", patch, root: "/home/u/build/app" })).toBe(
            "generated"
        );
        expect(classifyChange({ path: "/tmp/z1.log", patch, root: "/tmp" })).toBe("log");
    });

    it("never calls a brand new file formatting, however tidy it is", () => {
        expect(
            classifyChange({ path: "/repo/src/new.ts", patch: "@@ -0,0 +1,2 @@\n+const a = 1;\n+const b = 2;\n" })
        ).toBe("source");
    });
});

describe("silentReason", () => {
    const hidden = new Map([["log", 2] as const]);

    it("names one cause on its own terms when only one holds", () => {
        expect(silentReason({ covered: 0, uncaptured: 0, claimed: 0, stale: 0, suppressed: hidden })).toBe(
            "every changed file was a kind this config hides: 2 log"
        );
        expect(silentReason({ covered: 3, uncaptured: 0, claimed: 0, stale: 0, suppressed: new Map() })).toBe(
            "every changed file was already rendered natively"
        );
        expect(silentReason({ covered: 0, uncaptured: 0, claimed: 2, stale: 0, suppressed: new Map() })).toBe(
            "2 changed file(s) had already been rendered"
        );
        expect(silentReason({ covered: 0, uncaptured: 1, claimed: 0, stale: 0, suppressed: new Map() })).toBe(
            "1 changed file(s) had no captured before-state, over the capture cap"
        );
        expect(silentReason({ covered: 0, uncaptured: 0, claimed: 0, stale: 4, suppressed: new Map() })).toBe(
            "4 deletion(s) had already happened before this command began"
        );
        expect(silentReason({ covered: 0, uncaptured: 0, claimed: 0, stale: 0, suppressed: new Map() })).toBe(
            "no change since this command began"
        );
        expect(
            silentReason({ covered: 0, uncaptured: 0, claimed: 0, stale: 0, suppressed: new Map(), scratch: 2 })
        ).toBe("2 changed file(s) in a temp folder outside git, hidden by diff.showTempScratch");
        expect(
            silentReason({ covered: 0, uncaptured: 0, claimed: 0, stale: 0, suppressed: new Map(), created: 1 })
        ).toBe("1 file(s) the command created, known only from its named paths, hidden by diff.namedPathsShowCreated");
    });

    it("reports a mix as a mix, instead of claiming the first cause was everything", () => {
        // The suppressed branch used to come first and say "every changed file was a kind
        // this config hides" while files had also been rendered natively — so the reader
        // went and changed the wrong setting.
        const reason = silentReason({ covered: 1, uncaptured: 0, claimed: 0, stale: 0, suppressed: hidden });

        expect(reason).toBe("nothing left to print: a kind this config hides (2 log); 1 already rendered natively");
        expect(reason).not.toContain("every changed file");
    });

    it("lists every cause that holds, in a fixed order", () => {
        expect(silentReason({ covered: 1, uncaptured: 2, claimed: 3, stale: 4, suppressed: hidden })).toBe(
            "nothing left to print: a kind this config hides (2 log); 1 already rendered natively; 3 already rendered; 2 with no captured before-state, over the capture cap; 4 deletion(s) already gone before this command began"
        );
    });
});

describe("hiding a kind of change", () => {
    const base = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, showTempScratch: true, columns: 0 },
    };
    let scratch: string;

    beforeAll(() => {
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "gt-kinds-")));
    });

    afterAll(() => {
        rmSync(scratch, { recursive: true, force: true });
    });

    /** One command that rewrites a log the way a redirected test run does. */
    function runOver(log: string, categories: Partial<Record<string, boolean>>) {
        writeFileSync(log, "console.error\n  at saga.ts:33:13\n  at next\n");

        const diff = {
            ...DEFAULT_HOOKS_CONFIG.diff,
            showTempScratch: true,
            highlight: "none" as const,
            categories: { ...DEFAULT_HOOKS_CONFIG.diff.categories, ...categories },
        };
        const current = begin({ command: `bun /x/jest.ts > ${log}`, toolUseId: `kind-${calls}` }, diff);

        writeFileSync(log, "console.error\n");

        return runDiffPost({ payload: current, config: { ...base, diff } });
    }

    it("hides a scratch log by default and says so, and prints it when asked", () => {
        const quiet = runOver(join(scratch, "z1.log"), {});

        expect(quiet.files).toEqual([]);
        expect(quiet.reason).toContain("a kind this config hides");
        expect(quiet.reason).toContain("log");

        const loud = runOver(join(scratch, "z2.log"), { log: true });

        expect(loud.decision).toBe("emitted");
        expect(loud.message).toContain("z2.log");
    });

    it("hides a generated file by default too, and prints it when asked", () => {
        // Only the `log` category was exercised end to end. `generated` ships off as well,
        // and nothing proved the default or the override actually reached the renderer.
        const quiet = runOver(join(scratch, "bun.lock"), {});

        expect(quiet.files).toEqual([]);
        expect(quiet.reason).toContain("a kind this config hides");
        expect(quiet.reason).toContain("generated");

        const loud = runOver(join(scratch, "bun.lock"), { generated: true });

        expect(loud.decision).toBe("emitted");
        expect(loud.message).toContain("bun.lock");
    });

    it("names the kind in the header, so a block that is on sufferance says why", () => {
        const loud = runOver(join(scratch, "z3.log"), { log: true });

        expect(loud.message).toContain("· log");
    });

    it("leaves a plain source block untagged", () => {
        const note = join(scratch, "plain.ts");

        writeFileSync(note, "one\ntwo\n");

        const current = begin({ command: `bun /x/cli.ts ${note}`, toolUseId: `kind-src-${calls}` });

        writeFileSync(note, "one\nTWO-REAL\n");

        const decision = runDiffPost({ payload: current, config: base });

        expect(decision.message).toContain("TWO-REAL");
        expect(decision.message).not.toContain("·");
    });
});

describe("a command that edits AND commits in the same call", () => {
    // Measured 2026-09-21 in a live session: five commands edited the same file, four of them
    // finished with `git commit` and rendered nothing, the one that did not commit rendered.
    // `git status` is silent about a file the command just committed, because it is clean.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let repo2: string;

    const run = (args: string[]) => spawnSync("git", ["-C", repo2, ...args], { encoding: "utf8", env: process.env });

    beforeAll(() => {
        repo2 = realpathSync(mkdtempSync(join(tmpdir(), "gt-commits-")));
        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(repo2, "note.md"), "one\ntwo\nthree\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);
    });

    afterAll(() => {
        rmSync(repo2, { recursive: true, force: true });
    });

    it("renders the edit even though the commit made the file clean again", () => {
        const note = join(repo2, "note.md");
        const current = begin({ cwd: repo2, toolUseId: "commit-1" });

        writeFileSync(note, "one\nEDIT-THEN-COMMIT\nthree\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "same call"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toContain(note);
        expect(decision.message).toContain("EDIT-THEN-COMMIT");
        expect(decision.message).toContain("(+1 -1)");
    });

    it("shows only the shape of a key file whose BEGIN line the command removed, read against the base commit", () => {
        const key = join(repo2, "id_base_fixture");
        const rows = Array.from({ length: 40 }, (_, i) => `AAAABASEKEYLINE${String(i).padStart(2, "0")}`);
        writeFileSync(
            key,
            ["-----BEGIN OPENSSH PRIVATE KEY-----", ...rows, "-----END OPENSSH PRIVATE KEY-----", ""].join("\n")
        );
        run(["add", "-A"]);
        run(["commit", "-qm", "seed key"]);

        const current = begin({ cwd: repo2, toolUseId: "commit-key" });

        // The BEGIN line is gone and a key row far from the END line changed: the patch shows no END marker, so the
        // key pattern cannot mask it, and the current file no longer looks like a key.
        writeFileSync(
            key,
            [...rows.slice(0, 15), "NEWBASESECRETROW", ...rows.slice(16), "-----END OPENSSH PRIVATE KEY-----", ""].join(
                "\n"
            )
        );
        run(["add", "-A"]);
        run(["commit", "-qm", "strip key"]);

        const message = runDiffPost({ payload: current, config: plain }).message ?? "";

        expect(message).toContain("id_base_fixture");
        expect(message).not.toContain("BASESECRETROW");
        expect(message).not.toContain("AAAABASEKEYLINE");
        expect(message).not.toContain("BEGIN OPENSSH");
    });

    it("reads only the first 256 KB of a base blob, an absent path as empty and a failed read as null", () => {
        writeFileSync(join(repo2, "big-base.txt"), "z".repeat(300 * 1024));
        writeFileSync(join(repo2, "small-base.txt"), "small\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "seed big"]);

        expect(blobHead(repo2, "HEAD:big-base.txt")).toHaveLength(256 * 1024);
        expect(blobHead(repo2, "HEAD:small-base.txt")).toBe("small\n");
        expect(blobHead(repo2, "HEAD:never-committed.txt")).toBe("");
        // Not proven harmless: the caller masks the patch as a cookie jar.
        expect(blobHead(join(repo2, "no-such-dir"), "HEAD:small-base.txt")).toBeNull();
    });

    it("renders a file ONCE when the command commits it and then edits it again", () => {
        // Such a file is in the committed list AND still in `git status`, so it used to be
        // collected twice and rendered twice. `dedupeAcrossSessions` is off on purpose: the
        // claim ledger would mask the duplicate, and this pins the collector itself.
        const diff = { ...plain.diff, dedupeAcrossSessions: false };
        const twice = join(repo2, "twice.md");

        writeFileSync(twice, "one\ntwo\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "seed twice"]);

        const current = begin({ cwd: repo2, toolUseId: "commit-4" }, diff);

        writeFileSync(twice, "one\nCOMMITTED-EDIT\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "commit inside the call"]);
        writeFileSync(twice, "one\nCOMMITTED-EDIT\nAND-AGAIN\n");

        const decision = runDiffPost({ payload: current, config: { ...plain, diff } });

        expect(decision.files.filter((path) => path === twice)).toHaveLength(1);
    });

    it("does not blame the command for a commit that only moved HEAD", () => {
        // A commit of something staged by an EARLIER command: the file's mtime predates this
        // capture, so the mtime filter keeps it out.
        const older = join(repo2, "staged-earlier.md");

        writeFileSync(older, "old\ncontent\n");
        run(["add", "-A"]);

        const past = Date.now() / 1000 - 3600;

        utimesSync(older, past, past);

        const current = begin({ cwd: repo2, toolUseId: "commit-2" });

        run(["commit", "-qm", "commit only"]);

        expect(runDiffPost({ payload: current, config: plain }).files).not.toContain(older);
    });

    it("still works in a repository that has no commits at all", () => {
        const empty = realpathSync(mkdtempSync(join(tmpdir(), "gt-empty-")));

        spawnSync("git", ["-C", empty, "init", "-q"], { encoding: "utf8", env: process.env });

        const current = begin({ cwd: empty, toolUseId: "commit-3" });

        writeFileSync(join(empty, "fresh.md"), "brand\nnew\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("brand");

        rmSync(empty, { recursive: true, force: true });
    });
});

describe("a command that moves HEAD through history", () => {
    // Observed 2026-10-05 in a live session: `git rebase origin/master` printed 15 diffs and
    // "149 more files changed" for files that other people committed. The hook treats everything
    // between the old and the new HEAD as the command's edit, which is right for `git commit` and
    // wrong for a rebase, a pull, a merge, a checkout or a reset: those carry other people's work.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let repo3: string;

    const run = (args: string[]) => spawnSync("git", ["-C", repo3, ...args], { encoding: "utf8", env: process.env });
    const commitFile = (name: string, body: string, message: string) => {
        writeFileSync(join(repo3, name), body);
        run(["add", "-A"]);
        run(["commit", "-qm", message]);
    };

    beforeEach(() => {
        repo3 = realpathSync(mkdtempSync(join(tmpdir(), "gt-history-")));
        run(["init", "-q", "-b", "master"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        commitFile("base.md", "base\n", "init");
        run(["checkout", "-qb", "topic"]);
        commitFile("topic.md", "topic work\n", "topic");
        run(["checkout", "-q", "master"]);
        commitFile("upstream-1.md", "UPSTREAM-ONE\n", "upstream one");
        commitFile("upstream-2.md", "UPSTREAM-TWO\n", "upstream two");
    });

    afterEach(() => {
        rmSync(repo3, { recursive: true, force: true });
    });

    it("a rebase names the files that came with it and renders none of them", () => {
        run(["checkout", "-q", "topic"]);

        const current = begin({ cwd: repo3, toolUseId: "history-rebase", command: "git rebase master" });

        run(["rebase", "-q", "master"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toEqual([]);
        expect(decision.message ?? "").not.toContain("UPSTREAM-ONE");
        expect(decision.message ?? "").toContain("git rebase moved HEAD");
        expect(decision.message ?? "").toContain("2 file(s) came with it");
    });

    it("a checkout of another branch is not the command's edit either, deletions included", () => {
        const current = begin({ cwd: repo3, toolUseId: "history-checkout", command: "git checkout topic" });

        run(["checkout", "-q", "topic"]);

        const decision = runDiffPost({ payload: current, config: plain });

        // topic.md arrives, and both upstream files leave: three files differ between the two tips.
        expect(decision.files).toEqual([]);
        expect(decision.message ?? "").toContain("git checkout moved HEAD");
        expect(decision.message ?? "").toContain("3 file(s) came with it");
    });

    it("a fast-forward pull is a history move", () => {
        run(["checkout", "-q", "topic"]);
        run(["merge", "-q", "--ff-only", "master"]);
        run(["checkout", "-q", "master"]);
        run(["reset", "-q", "--hard", "HEAD~2"]);

        const current = begin({ cwd: repo3, toolUseId: "history-ff", command: "git merge topic" });

        run(["merge", "-q", "--ff-only", "topic"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toEqual([]);
        expect(decision.message ?? "").toContain("git merge moved HEAD");
    });

    it("a commit the command makes AFTER the rebase still renders, and the upstream files still do not", () => {
        run(["checkout", "-q", "topic"]);

        const current = begin({ cwd: repo3, toolUseId: "history-then-commit", command: "git rebase master && commit" });

        run(["rebase", "-q", "master"]);
        commitFile("own.md", "OWN-WORK-AFTER-REBASE\n", "own work");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toEqual([join(repo3, "own.md")]);
        expect(decision.message).toContain("OWN-WORK-AFTER-REBASE");
        expect(decision.message ?? "").not.toContain("UPSTREAM-ONE");
        expect(decision.message ?? "").toContain("git rebase moved HEAD");
    });

    it("negative control: a plain commit is still the command's own edit", () => {
        const current = begin({ cwd: repo3, toolUseId: "history-plain-commit", command: "edit and commit" });

        commitFile("mine.md", "PLAIN-COMMIT-WORK\n", "mine");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toEqual([join(repo3, "mine.md")]);
        expect(decision.message).toContain("PLAIN-COMMIT-WORK");
        expect(decision.message ?? "").not.toContain("moved HEAD");
    });
});

describe("a deletion that is still sitting in `git status`", () => {
    // `git status` reports a deletion until it is committed, and a deletion has no mtime, so
    // the `since` filter that gates every edit cannot gate it. Measured 2026-09-21 on one
    // `git rm --cached`: 14 renders over seven minutes, one per later command in that
    // repository, 13 of them spurious.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    // Named, because this file's other sessions leave captures behind that read as commands
    // still running in `repo`, and an unnamed change beside one of those is not attributable.
    const command = "bun run prune doomed.ts";

    beforeAll(() => {
        writeFileSync(join(repo, "doomed.ts"), "one\ntwo\nthree\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "doomed"]);
    });

    afterAll(() => {
        git(["checkout", "--", "doomed.ts"]);
        rmSync(sessionDir("claude", "gt-diff-gone"), { recursive: true, force: true });
    });

    it("renders the removal once, on the command that made it", () => {
        const removing = begin({ sessionId: "gt-diff-gone", command, toolUseId: "gone-1" }, plain.diff);

        rmSync(join(repo, "doomed.ts"));

        const decision = runDiffPost({ payload: removing, config: plain });

        expect(decision.message).toContain("Deleted");
        expect(decision.message).toContain("two");
    });

    it("says nothing on the next command, though git still reports the deletion", () => {
        // The precondition, asserted rather than assumed: git has not forgotten it.
        expect(statusEntries(repo).some((entry) => entry.path === "doomed.ts" && isDeleted(entry))).toBe(true);

        const later = begin({ sessionId: "gt-diff-gone", command, toolUseId: "gone-2" }, plain.diff);
        const decision = runDiffPost({ payload: later, config: plain });

        expect(decision.decision).toBe("silent");
        expect(decision.reason).toContain("already happened before this command began");
    });

    it("renders a LATER deletion of the same path, after a restore the hook never rendered", () => {
        // `git checkout` leaves the file clean, so no render ever replaced the first deletion's
        // claim. A fixed deletion key made this second, separate deletion read as rendered.
        git(["checkout", "--", "doomed.ts"]);

        const again = begin({ sessionId: "gt-diff-gone", command, toolUseId: "gone-3" }, plain.diff);

        rmSync(join(repo, "doomed.ts"));

        const decision = runDiffPost({ payload: again, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("Deleted");
    });
});

describe("the render claim, on its own", () => {
    const solo = "gt-diff-claim-solo";
    // NOT `join(repo, …)`: `repo` is assigned in a `beforeAll`, so a describe body reading it
    // throws at collection time. `claimChange` only ever hashes the path, never stats it.
    const one = join(tmpdir(), "gt-claim-unit-one.ts");
    const two = join(tmpdir(), "gt-claim-unit-two.ts");

    const three = join(tmpdir(), "gt-claim-unit-three.ts");
    const keys = [
        { path: one, mtimeMs: 1_700_000_000_000, size: 42 },
        { path: two, mtimeMs: 1, size: 10 },
        { path: two, mtimeMs: 2, size: 10 },
        { path: three, mtimeMs: 1, size: 5 },
        { path: three, mtimeMs: 2, size: 5 },
    ];

    afterAll(() => {
        for (const key of keys) {
            rmSync(join(claimsRoot(), claimFileName(key)), { force: true });
        }
    });

    it("lets exactly one session claim a NEWER state of a path another session already printed", () => {
        // The takeover of an older claim used to be a read and then a plain write, so two
        // sessions arriving at the same new state could both win. Now each state is its own
        // exclusive create.
        expect(claimChange({ path: three, mtimeMs: 1, size: 5 }, "gt-claim-a")).toBe(true);
        expect(claimChange({ path: three, mtimeMs: 2, size: 5 }, "gt-claim-b")).toBe(true);
        expect(claimChange({ path: three, mtimeMs: 2, size: 5 }, "gt-claim-c")).toBe(false);
        expect(claimFileName({ path: three, mtimeMs: 1, size: 5 })).not.toBe(
            claimFileName({ path: three, mtimeMs: 2, size: 5 })
        );
    });

    it("does not let ONE session print the same state twice", () => {
        const key = { path: one, mtimeMs: 1_700_000_000_000, size: 42 };

        expect(claimChange(key, solo)).toBe(true);
        expect(claimChange(key, solo)).toBe(false);
    });

    it("still prints the NEXT state of that same path", () => {
        expect(claimChange({ path: two, mtimeMs: 1, size: 10 }, solo)).toBe(true);
        expect(claimChange({ path: two, mtimeMs: 2, size: 10 }, solo)).toBe(true);
    });
});

describe("one message, fitted to what the harness will actually show", () => {
    // Measured 2026-09-21 over 206 PostToolUse messages in one session: the largest shown
    // whole was 9814 bytes, the smallest cut was about 10138, and 13 of the 206 were cut. A
    // cut message keeps the first file and loses the last, silently.
    const block = (name: string, lines: number): DiffBlock => ({
        head: `head ${name}`,
        body: Array.from({ length: lines }, (_, index) => ({
            text: `${name} line ${index} ${"x".repeat(40)}`,
            changed: false,
            at: index + 1,
        })),
    });
    const budget = (bytes: number) => ({ ...DEFAULT_HOOKS_CONFIG.diff, maxMessageChars: bytes });

    it("never exceeds maxMessageChars", () => {
        expect(assembleMessage([block("a", 60), block("b", 60)], budget(600)).length).toBeLessThanOrEqual(600);
    });

    it("counts the budget in UTF-8 bytes, so accented text cannot overrun it", () => {
        const accented: DiffBlock = {
            head: "head č",
            body: Array.from({ length: 60 }, (_, index) => ({
                text: `řádek ${index} ${"č".repeat(40)}`,
                changed: true,
                at: index + 1,
            })),
        };
        const message = assembleMessage([accented, block("b", 10)], budget(600));

        // Claude Code counts `.length`, so an accented letter costs one unit, not two bytes.
        expect(message.length).toBeLessThanOrEqual(600);
        expect(Buffer.byteLength(message, "utf8")).toBeGreaterThan(600);
    });

    it("keeps EVERY header, because losing the last file is the bug being fixed", () => {
        const message = assembleMessage([block("a", 200), block("b", 1)], budget(400));

        expect(message).toContain("head a");
        expect(message).toContain("head b");
    });

    it("does not let a large diff starve a one-line change listed after it", () => {
        expect(assembleMessage([block("big", 200), block("small", 1)], budget(900))).toContain("small line 0");
    });

    it("says how many lines it dropped", () => {
        expect(assembleMessage([block("a", 50)], budget(300))).toMatch(/… \d+ more lines/);
    });

    it("leaves a message that already fits completely alone", () => {
        const message = assembleMessage([block("a", 3)], budget(9_000));

        expect(message).toContain("a line 2");
        expect(message).not.toMatch(/more lines/);
    });

    it("still caps one file at maxLinesPerFile", () => {
        const message = assembleMessage([block("a", 200)], { ...budget(500_000), maxLinesPerFile: 4 });

        expect(message.split("\n").filter((line) => line.startsWith("a line")).length).toBe(4);
    });
});

describe("a harness that cannot show a diff", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };

    it("renders nothing for grok, on a call that really did change a file", () => {
        const current = begin({ harness: "grok" });

        writeFileSync(join(repo, "kept.ts"), "alpha\nGROK-EDIT\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("skip");
        expect(decision.message).toBeUndefined();

        git(["checkout", "--", "kept.ts"]);
        rmSync(sessionDir("grok", "gt-diff-test"), { recursive: true, force: true });
    });

    it("still renders the same change for claude, so the gate is the harness and nothing else", () => {
        const current = begin();

        writeFileSync(join(repo, "kept.ts"), "alpha\nCLAUDE-EDIT\ncharlie\ndelta\necho\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.decision).toBe("emitted");
        expect(decision.message).toContain("CLAUDE-EDIT");

        git(["checkout", "--", "kept.ts"]);
    });
});

describe("the budget buys the change before the context", () => {
    // One four-line edit, rendered the way git emits it: context lines FIRST. Every line is
    // about 95 bytes, so a budget can be set to a whole number of them.
    const edit = (name: string): DiffBlock => ({
        head: `head ${name}`,
        body: [
            { text: `${name} context one ${"x".repeat(80)}`, changed: false, at: 1 },
            { text: `${name} context two ${"x".repeat(80)}`, changed: false, at: 2 },
            { text: `${name} context three ${"x".repeat(78)}`, changed: false, at: 3 },
            { text: `${name} CHANGED plus ${"x".repeat(78)}`, changed: true, at: null },
            { text: `${name} CHANGED minus ${"x".repeat(77)}`, changed: true, at: null },
            { text: `${name} context four ${"x".repeat(79)}`, changed: false, at: 4 },
        ],
    });
    const budget = (bytes: number) => ({ ...DEFAULT_HOOKS_CONFIG.diff, maxMessageChars: bytes });

    it("prints the added and removed lines and not the context around them", () => {
        const message = assembleMessage([edit("a")], budget(300));

        expect(message).toContain("CHANGED plus");
        expect(message).toContain("CHANGED minus");
        expect(message).not.toContain("context");
    });

    it("gives EVERY file of a wide sweep a real change line", () => {
        // The measured failure, 2026-09-22: 15 parity contracts, each a four-line edit, and
        // every block printed two context lines and elided all eight of its changed lines.
        const names = Array.from({ length: 15 }, (_, index) => `f${String(index + 1).padStart(2, "0")}`);
        const message = assembleMessage(
            names.map((name) => edit(name)),
            budget(2_200)
        );

        for (const name of names) {
            expect(message).toContain(`${name} CHANGED plus`);
            expect(message).not.toContain(`${name} context`);
        }
    });

    it("does not buy syntax colour for a context line the budget will not print", () => {
        const one = edit("a");
        let spawns = 0;

        one.colour = () => {
            spawns += 1;
            return [];
        };

        assembleMessage([one], budget(300));

        expect(spawns).toBe(0);
    });

    it("refuses the spawn when context prints but the colour would not fit beside it", () => {
        const one = edit("a");
        let spawns = 0;

        one.colour = () => {
            spawns += 1;
            return [];
        };

        // A budget that fits every plain line and nothing more. `bat` adds at least 22 bytes
        // per line, so the spawn could only be refused line by line afterwards.
        const message = assembleMessage([one], budget(650));

        expect(message).toContain("context one");
        expect(message).not.toMatch(/more lines/);
        expect(spawns).toBe(0);
    });

    it("does buy it, once, for the context lines that do print", () => {
        const one = edit("a");
        let spawns = 0;

        const tint = (text: string) => `\x1b[36m${text}\x1b[0m`;
        one.colour = () => {
            spawns += 1;
            return one.body.filter((line) => line.at !== null).map((line) => tint(line.text));
        };

        const message = assembleMessage([one], budget(100_000));

        expect(spawns).toBe(1);
        expect(message).toContain(tint(one.body[0]?.text ?? ""));
    });

    it("keeps a masked context line plain when the file's coloured line still holds the secret", () => {
        // `bat` reads the file on disk; the patch was masked. The coloured original must not replace the mask.
        const one = edit("a");
        const masked = one.body[0];
        if (masked) {
            masked.text = 'a context one token = "[redacted]"';
        }

        one.colour = () => ['\x1b[36ma context one token = "sk-ant-FIXTURE-SECRET-0123456789"\x1b[0m'];

        const message = assembleMessage([one], budget(100_000));

        expect(message).toContain('token = "[redacted]"');
        expect(message).not.toContain("FIXTURE-SECRET");
    });
});

describe("a `cd` through a variable the command set itself", () => {
    // Measured 2026-09-22: a sweep written as `P=<worktree>` then `cd "$P"` left the hook
    // watching the session cwd, which was a DIFFERENT checkout. Two edited files produced no
    // diff, and the decision log recorded the wrong repository as the only root.
    let other: string;

    beforeAll(() => {
        other = realpathSync(mkdtempSync(join(tmpdir(), "gt-cdvar-")));
    });

    afterAll(() => {
        rmSync(other, { recursive: true, force: true });
    });

    it("follows a double-quoted reference", () => {
        expect(commandDirs(`P=${other}\ncd "$P" && bun x`, repo)).toEqual([repo, other]);
    });

    it("follows a reference with a path after it", () => {
        mkdirSync(join(other, "sub"), { recursive: true });

        expect(commandDirs(`P=${other}\ncd "$P/sub" && bun x`, repo)).toEqual([repo, join(other, "sub")]);
    });

    it("follows a bare and a braced reference", () => {
        expect(commandDirs(`P=${other}\ncd $P && bun x`, repo)).toEqual([repo, other]);
        expect(commandDirs(`P=${other}\ncd \${P} && bun x`, repo)).toEqual([repo, other]);
    });

    it("follows chained relative cds from where the previous one landed", () => {
        mkdirSync(join(other, "packages", "api"), { recursive: true });

        const packages = join(other, "packages");
        const api = join(packages, "api");

        expect(commandDirs(`cd ${other} && cd packages && cd api && bun x`, repo)).toEqual([
            repo,
            other,
            packages,
            api,
        ]);
        expect(commandDirs(`cd ${api} && cd .. && bun x`, repo)).toEqual([repo, api, packages]);
    });

    it("refuses a SINGLE-quoted reference, which the shell does not expand", () => {
        expect(commandDirs(`P=${other}\ncd '$P' && bun x`, repo)).toEqual([repo]);
    });

    it("🛑 never reads the environment, only what the command assigned", () => {
        // `$HOME` always resolves in this process, and it is never what the command saw.
        expect(commandDirs('cd "$HOME" && bun x', repo)).toEqual([repo]);
        expect(commandDirs('cd "$NOT_SET_ANYWHERE" && bun x', repo)).toEqual([repo]);
    });

    it("drops a variable-prefixed target that does not exist", () => {
        expect(commandDirs(`P=${other}\ncd "$P/missing" && bun x`, repo)).toEqual([repo]);
    });

    it("does not read the assignment itself as a file the command named", () => {
        const named = namedArguments(`P=${other}\ncd "$P" && bun x`, [repo]);

        expect(named.filter((path) => path.includes("P="))).toEqual([]);
    });
});

describe("highlighting is skipped when nothing would use it", () => {
    // 🛑 One `bat` spawn per changed file sits on the hot path. Measured 2026-09-22 on a
    // 15-file change that rewrote every line: 597 ms with highlighting against 159 ms
    // without, for BYTE-IDENTICAL output, because only CONTEXT lines are ever coloured.
    const batty = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "truecolor" as const };
    const range = { from: 1, to: 4 };
    const rewrite = "@@ -1,2 +1,2 @@\n-old one\n-old two\n+new one\n+new two";
    const edited = "@@ -1,3 +1,3 @@\n kept line\n-old two\n+new two\n kept three";
    const batPresent = spawnSync("bat", ["--version"], { encoding: "utf8", env: process.env }).status === 0;

    it("sees a context line, or its absence", () => {
        expect(hasContext(rewrite)).toBe(false);
        expect(hasContext(edited)).toBe(true);
    });

    it("returns nothing for a patch that rewrote every line", () => {
        // 🛑 The file must EXIST. Pointed at a missing path, `bat` exits non-zero and the
        // function returns [] whether the skip is there or not, so the test passed for the
        // wrong reason and a planted regression went unnoticed.
        const file = join(repo, "rewritten.ts");

        writeFileSync(file, "const kept = 1;\nconst two = 2;\nconst three = 3;\n");

        try {
            expect(highlightRange({ path: file, range, config: batty, patch: rewrite })).toEqual([]);

            if (batPresent) {
                // The positive control for this very assertion: same file, same range, same
                // config, and the ONLY difference is a patch that has context.
                expect(highlightRange({ path: file, range, config: batty, patch: edited }).length).toBeGreaterThan(0);
            }
        } finally {
            // The repository is shared: a dirty file left here is in every later call's `git status`.
            rmSync(file, { force: true });
        }
    });

    it("still highlights a patch that KEPT lines, which is the normal case", () => {
        if (!batPresent) {
            // CI images do not all carry `bat`, and the point here is the negative control:
            // the skip above must not have disabled highlighting outright.
            expect(hasContext(edited)).toBe(true);
            return;
        }

        const file = join(repo, "highlight-me.ts");

        writeFileSync(file, "const kept = 1;\nconst two = 2;\nconst three = 3;\n");

        try {
            expect(highlightRange({ path: file, range, config: batty, patch: edited }).length).toBeGreaterThan(0);
        } finally {
            rmSync(file, { force: true });
        }
    });

    it("still returns nothing when highlighting is off entirely", () => {
        const off = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const };

        expect(highlightRange({ path: join(repo, "anything.ts"), range, config: off, patch: edited })).toEqual([]);
    });
});

describe("listing a wide untracked directory", () => {
    let wide: string;

    beforeAll(() => {
        wide = realpathSync(mkdtempSync(join(tmpdir(), "gt-wide-")));
        spawnSync("git", ["-C", wide, "init", "-q"], { encoding: "utf8", env: process.env });
        mkdirSync(join(wide, "many"), { recursive: true });

        // About 200 KB of names: well past the listing buffer a limit of 5 buys (64 KB).
        for (let index = 0; index < 4000; index += 1) {
            writeFileSync(join(wide, "many", `entry-${"x".repeat(30)}-${String(index).padStart(5, "0")}.txt`), "");
        }
    });

    afterAll(() => {
        rmSync(wide, { recursive: true, force: true });
    });

    it("stops at the limit and returns only whole names, even when git outgrows the buffer", () => {
        const names = untrackedFilesIn(wide, "many/", 5);

        expect(names).toHaveLength(5);

        for (const name of names ?? []) {
            expect(name).toMatch(/^many\/entry-x{30}-\d{5}\.txt$/);
        }
    });

    it("says null, not empty, when git cannot list at all", () => {
        expect(untrackedFilesIn(join(wide, "not-a-repo-at-all"), "many/", 5)).toBeNull();
    });

    describe("several untracked directories", () => {
        const small = ["few/", "other dir/", "third/"];

        beforeAll(() => {
            writeFileSync(join(wide, ".gitignore"), "*.log\n");

            for (const name of ["few/a.txt", "few/deep/b.txt", "few/ignored.log", "other dir/c.txt", "pat[x]/d.txt"]) {
                mkdirSync(dirname(join(wide, name)), { recursive: true });
                writeFileSync(join(wide, name), "");
            }

            for (let index = 0; index < 8; index += 1) {
                mkdirSync(join(wide, "third"), { recursive: true });
                writeFileSync(join(wide, "third", `t-${index}.txt`), "");
            }
        });

        it("lists them with one git process, each with the answer of its own listing", async () => {
            const each = await withSpawnCounter(async () => untrackedFilesInEach(wide, small, 5));

            expect(each.count).toBe(1);
            expect(each.result.get("few/")).toEqual(["few/a.txt", "few/deep/b.txt"]);
            expect(each.result.get("third/")).toHaveLength(5);

            for (const dir of small) {
                expect(each.result.get(dir)).toEqual(untrackedFilesIn(wide, dir, 5));
            }
        });

        it("lists a directory git would read as a pattern by itself", async () => {
            const each = await withSpawnCounter(async () => untrackedFilesInEach(wide, [...small, "pat[x]/"], 5));

            expect(each.count).toBe(2);
            expect(each.result.get("pat[x]/")).toEqual(untrackedFilesIn(wide, "pat[x]/", 5));
            expect(each.result.get("few/")).toEqual(["few/a.txt", "few/deep/b.txt"]);
        });

        it("falls back to one listing each when the batch outgrows one directory's buffer", async () => {
            const dirs = ["many/", ...small];
            const each = await withSpawnCounter(async () => untrackedFilesInEach(wide, dirs, 5));

            // The batch, then each of the four by itself.
            expect(each.count).toBe(5);

            for (const dir of dirs) {
                expect(each.result.get(dir)).toEqual(untrackedFilesIn(wide, dir, 5));
            }
        });

        it("says null for every directory when git cannot list at all, and starts nothing for none", async () => {
            const broken = untrackedFilesInEach(join(wide, "not-a-repo-at-all"), small, 5);
            const none = await withSpawnCounter(async () => untrackedFilesInEach(wide, [], 5));

            expect([...broken.values()]).toEqual([null, null, null]);
            expect(none.count).toBe(0);
        });

        it("stops at its deadline: a listing out of time fails for each directory and is never listed again", async () => {
            // A git that never answers, so the batch always runs out of time. A real git on a fast runner
            // listed this tree within 1 ms, which made a tiny budget no proof of the deadline.
            const slowBin = realpathSync(mkdtempSync(join(tmpdir(), "gt-slow-git-")));
            const slowGit = join(slowBin, "git");
            const path = process.env.PATH;
            writeFileSync(slowGit, "#!/bin/sh\nexec sleep 30\n");
            chmodSync(slowGit, 0o755);
            process.env.PATH = `${slowBin}:${path ?? ""}`;

            try {
                const dirs = [...small, "pat[x]/"];
                const each = await withSpawnCounter(async () => untrackedFilesInEach(wide, dirs, 5, { budgetMs: 300 }));

                // Without the shared deadline the batch, then each directory by itself: five listings, each unbounded.
                expect(each.count).toBe(1);
                expect(dirs.map((dir) => each.result.get(dir))).toEqual([null, null, null, null]);
            } finally {
                process.env.PATH = path;
                rmSync(slowBin, { recursive: true, force: true });
            }
        });
    });
});

describe("a change another session made", () => {
    // Measured 2026-09-30: a session ran one command in a shared checkout while a second
    // session rewrote a file there, and the first session was shown that diff. Its transcript
    // never named the file in any tool input.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };
    let shared: string;
    let turn = 0;

    function as(session: string, overrides: Partial<HookPayload>, diff: DiffConfig = plain.diff): HookPayload {
        turn += 1;
        return begin({ sessionId: session, toolUseId: `attr-${turn}`, cwd: shared, ...overrides }, diff);
    }

    const own = (overrides: Partial<HookPayload>, diff?: DiffConfig) => as("gt-attr-mine", overrides, diff);
    const other = (overrides: Partial<HookPayload>) => as("gt-attr-other", overrides);

    beforeAll(() => {
        shared = realpathSync(mkdtempSync(join(tmpdir(), "gt-attr-")));

        const run = (args: string[]) =>
            spawnSync("git", ["-C", shared, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        mkdirSync(join(shared, "src"), { recursive: true });

        for (const name of ["lifecycle.ts", "readme.md", "plan.md", "codemod-target.ts"]) {
            writeFileSync(join(shared, "src", name), "one\ntwo\nthree\n");
        }

        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);
    });

    afterAll(() => {
        rmSync(shared, { recursive: true, force: true });

        for (const session of ["gt-attr-mine", "gt-attr-other"]) {
            rmSync(sessionDir("claude", session), { recursive: true, force: true });
        }
    });

    it("does not show a file a second session wrote with Edit during the command", () => {
        const mine = own({ command: "bun run build" });
        const lifecycle = join(shared, "src", "lifecycle.ts");

        writeFileSync(lifecycle, "one\nOTHER-SESSION\nthree\n");
        noteFileToolInput(payload({ sessionId: "gt-attr-other", tool: "Write", toolInput: { file_path: lifecycle } }));

        const decision = runDiffPost({ payload: mine, config: plain });

        expect(decision.files).not.toContain(lifecycle);
        expect(decision.message ?? "").not.toContain("OTHER-SESSION");
        expect(decision.message).toBe("1 file(s) changed by others in this root: src/lifecycle.ts");
        expect(decision.others).toEqual([lifecycle]);
    });

    it("does not show a file changed while another session's command was running there", () => {
        const readme = join(shared, "src", "readme.md");
        // A command that names nothing, beside another session's running command: not provable.
        const theirs = other({ command: "bun run gen" });
        const unnamed = own({ command: "bun run build" });

        writeFileSync(readme, "one\nWHOSE-EDIT\nthree\n");

        const decision = runDiffPost({ payload: unnamed, config: plain });

        expect(decision.files).not.toContain(readme);
        expect(decision.message).toContain("with no proof they are this session's:");
        expect(decision.others).toContain(readme);
        expect(decision.declined?.[readme]).toBe("unproven");

        // `cd src` names a directory strictly INSIDE the root, so that command owns `src/`.
        const cdInto = as("gt-attr-cd", { command: "cd src && bun run build" });

        writeFileSync(readme, "one\nWHOSE-EDIT-2\nthree\n");

        expect(runDiffPost({ payload: cdInto, config: plain }).files).toContain(readme);

        runDiffPost({ payload: theirs, config: plain });
        rmSync(sessionDir("claude", "gt-attr-cd"), { recursive: true, force: true });
    });

    it("shows a file an EARLIER tool input of this session named, even beside another session", () => {
        const plan = join(shared, "src", "plan.md");
        const transcript = join(shared, "..", `gt-attr-transcript-${process.pid}.jsonl`);
        const line = (input: Record<string, unknown>, name: string) =>
            `${SafeJSON.stringify({ type: "assistant", cwd: shared, message: { content: [{ type: "tool_use", name, input }] } })}\n`;

        // A Read earlier in the session, found by tailing the transcript, never by a hook of its own.
        writeFileSync(transcript, line({ file_path: "src/plan.md" }, "Read"));

        const theirs = other({ command: "bun run gen" });
        const mine = own({ command: "bun run build", transcriptPath: transcript });

        writeFileSync(plan, "one\nMENTIONED-EARLIER\nthree\n");

        const decision = runDiffPost({ payload: mine, config: plain });

        expect(decision.files).toContain(plan);
        expect(decision.message).toContain("MENTIONED-EARLIER");

        runDiffPost({ payload: theirs, config: plain });
        rmSync(transcript, { force: true });
    });

    it("shows a codemod's unnamed change when no other writer was in the root, never for a read-only command", () => {
        const target = join(shared, "src", "codemod-target.ts");
        const codemod = own({ command: "bun scripts/rename-symbols.ts" });

        writeFileSync(target, "one\nCODEMOD\nthree\n");

        const ran = runDiffPost({ payload: codemod, config: plain });

        expect(ran.files).toContain(target);
        expect(ran.message).toContain("CODEMOD");

        const status = own({ command: "git status --short | head" });

        writeFileSync(target, "one\nWHILE-READING\nthree\n");

        const read = runDiffPost({ payload: status, config: plain });

        expect(read.files).not.toContain(target);
        // Not even a line: a command that only reads gets no news about other writers.
        expect(read.decision).toBe("silent");
    });

    it("hides the others line when othersSummary is hidden", () => {
        const diff = { ...plain.diff, othersSummary: "hidden" as const };
        const status = own({ command: "git log -1" }, diff);

        writeFileSync(join(shared, "src", "lifecycle.ts"), "one\nHIDDEN-LINE\nthree\n");

        const decision = runDiffPost({ payload: status, config: { ...plain, diff } });

        expect(decision.decision).toBe("silent");
        expect(decision.reason).toContain("not attributable to this session");
        expect(decision.message).toBeUndefined();
    });
});

describe("a dirty tree past the capture cap", () => {
    // Measured 2026-09-30 on the vault: 835 dirty entries against a 400-file cap, and the notes
    // a session was editing were among the 435 left out, so its edits printed nothing.
    const diff = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, maxCaptureFiles: 2 };
    const plain = { ...DEFAULT_HOOKS_CONFIG, diff };
    let vault: string;

    beforeAll(() => {
        vault = realpathSync(mkdtempSync(join(tmpdir(), "gt-cap-")));

        const run = (args: string[]) =>
            spawnSync("git", ["-C", vault, ...args], { encoding: "utf8", env: process.env });

        run(["init", "-q"]);
        run(["config", "user.email", "probe@local"]);
        run(["config", "user.name", "probe"]);
        writeFileSync(join(vault, "seed.md"), "seed\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);
        mkdirSync(join(vault, "inbox"), { recursive: true });

        // One wholly-untracked directory holding more files than the capture may take.
        // Backdated, so only what the command itself touches is newer than its stamp.
        const past = new Date(Date.now() - 60_000);

        for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) {
            writeFileSync(join(vault, "inbox", name), `${name}\nbody\n`);
            utimesSync(join(vault, "inbox", name), past, past);
        }
    });

    afterAll(() => {
        rmSync(vault, { recursive: true, force: true });
        rmSync(sessionDir("claude", "gt-cap-mine"), { recursive: true, force: true });
    });

    it("diffs a NEW file against empty, names an uncaptured one, and captures a mentioned one first", () => {
        // An earlier command of this session named e.md, the largest name in sort order.
        begin({ sessionId: "gt-cap-mine", toolUseId: "cap-0", cwd: vault, command: "cat inbox/e.md" }, diff);

        const current = begin(
            { sessionId: "gt-cap-mine", toolUseId: "cap-1", cwd: vault, command: "bun run sync" },
            diff
        );

        writeFileSync(join(vault, "inbox", "new-note.md"), "brand\nNEW-NOTE\n");
        writeFileSync(join(vault, "inbox", "e.md"), "e.md\nMENTIONED-DELTA\n");
        writeFileSync(join(vault, "inbox", "c.md"), "c.md\nUNCAPTURED\n");

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message).toContain("NEW-NOTE");
        expect(decision.message).toContain("MENTIONED-DELTA");
        expect(decision.message).toContain("(+1 -1)");
        expect(decision.message ?? "").not.toContain("UNCAPTURED");
        expect(decision.message).toContain("1 dirty file(s) changed with no captured before-state: inbox/c.md");
        expect(decision.message ?? "").not.toContain("inbox/a.md");
    });
});

describe("mention extraction", () => {
    it("reads paths out of heredoc bodies, inline scripts and --file flags", () => {
        const found = textPaths(
            [
                "cd /work/app && python3 - <<'EOF'",
                'p="src/notes/README.md"; open(p,"w")',
                "EOF",
                "bun -e 'await Bun.write(\"docs/out.md\", x)'",
                "fable-replace --file=/tmp/ops.json src/a.ts,src/b.ts lib/x.ts:42",
                "echo https://example.com/not/a/path $HOME/nope",
            ].join("\n")
        );

        expect(found).toEqual(
            expect.arrayContaining([
                "/work/app",
                "src/notes/README.md",
                "docs/out.md",
                "/tmp/ops.json",
                "src/a.ts",
                "src/b.ts",
                "lib/x.ts",
            ])
        );
        expect(found.some((token) => token.includes("example.com"))).toBe(false);
        expect(found.some((token) => token.includes("nope"))).toBe(false);
    });

    it("skips a path fragment that a variable completes, and an excluded glob", () => {
        // Observed 2026-10-04: a script written through a heredoc held `src/${n}/` and
        // `--glob '!**/cache/**'`. The fragment became `src/`, resolved against the main
        // checkout, and every file another session changed under src was shown as this one's.
        const found = textPaths(
            [
                "cd /tmp/scratch && cat > scan.ts <<'EOF'",
                "const pat = `src/${n}/|@app/${n}/`;",
                'Bun.spawnSync(["rg", "-l", "-e", pat, "--glob", "!**/cache/**", `${home}/.zshrc`]);',
                "EOF",
                "bun scan.ts src/keep.ts",
            ].join("\n")
        );

        expect(found).toEqual(expect.arrayContaining(["/tmp/scratch", "scan.ts", "src/keep.ts"]));
        expect(found).not.toContain("src/");
        expect(found).not.toContain("@app/");
        expect(found).not.toContain("**/cache/**");
    });

    it("never lets the repository root itself, or a glob over it, cover every file", () => {
        const root = "/work/app";
        const mentions = mentionsFrom([root, `${root}/src/feature`, `glob:${root}/**/*.ts`, `glob:${root}/docs/*.md`]);

        expect(covers({ mentions, file: `${root}/src/feature/x.ts`, root })).toBe(true);
        expect(covers({ mentions, file: `${root}/docs/y.md`, root })).toBe(true);
        expect(covers({ mentions, file: `${root}/src/other/z.ts`, root })).toBe(false);
    });

    it("an EARLIER mention reaches only a directory's direct children and a glob without **", () => {
        const root = "/work/app";
        // `ls <root>/src/` and `rg x <root>/src/` earlier in a session are what claimed every
        // file under `src` for it, another session's new file included.
        const mentions = mentionsFrom([`${root}/src`, `glob:${root}/lib/**/*.ts`, `glob:${root}/docs/*.md`]);

        expect(covers({ mentions, file: `${root}/src/index.ts`, root, reach: "shallow" })).toBe(true);
        expect(covers({ mentions, file: `${root}/src/utils/services/lifecycle.ts`, root, reach: "shallow" })).toBe(
            false
        );
        expect(covers({ mentions, file: `${root}/src/utils/services/lifecycle.ts`, root, reach: "deep" })).toBe(true);
        expect(covers({ mentions, file: `${root}/lib/deep/a.ts`, root, reach: "shallow" })).toBe(false);
        expect(covers({ mentions, file: `${root}/docs/y.md`, root, reach: "shallow" })).toBe(true);
    });

    it("attribution from an EARLIER mention needs the file itself, not its directory", () => {
        const root = "/work/app";
        // Observed 2026-10-01: a session that once named `Sources/Hub` was shown another
        // session's edit of `Sources/Hub/HubMainMenu.swift`.
        const mentions = mentionsFrom([
            `${root}/Sources/Hub`,
            `${root}/Sources/Hub/HubWindow.swift`,
            `glob:${root}/docs/*.md`,
        ]);

        expect(covers({ mentions, file: `${root}/Sources/Hub/HubWindow.swift`, root, reach: "file" })).toBe(true);
        expect(covers({ mentions, file: `${root}/Sources/Hub/HubMainMenu.swift`, root, reach: "file" })).toBe(false);
        expect(covers({ mentions, file: `${root}/docs/y.md`, root, reach: "file" })).toBe(false);
    });

    it("classifies read-only commands, and anything that writes or runs a program as a runner", () => {
        expect(readOnlyCommand("git -C /work status --short | head -5")).toBe(true);
        expect(readOnlyCommand('rg -n "rm -rf" src && cat a.ts | wc -l')).toBe(true);
        expect(readOnlyCommand("git status > /tmp/status.txt")).toBe(false);
        expect(readOnlyCommand("sed -i '' s/a/b/ x.ts")).toBe(false);
        expect(readOnlyCommand("find . -name '*.log' -delete")).toBe(false);
        expect(readOnlyCommand("git commit -m x")).toBe(false);
        expect(readOnlyCommand("bun scripts/codemod.ts")).toBe(false);
        // Reading commands that write through their own flags or programs.
        expect(readOnlyCommand("sort -o out.txt in.txt")).toBe(false);
        expect(readOnlyCommand("tree -o report.txt")).toBe(false);
        expect(readOnlyCommand('awk \'BEGIN { print "x" > "out" }\'')).toBe(false);
        expect(readOnlyCommand("sed 's/a/b/w out.txt' f")).toBe(false);
        expect(readOnlyCommand("rg -n foo | sort | uniq -c")).toBe(true);
        expect(readOnlyCommand("awk '{print $1}' f")).toBe(true);
    });
});

describe("writerChanges: fable-replace's journal names the files a sweep wrote", () => {
    it("a run that started before the command, or that names no session, is not this call's", () => {
        const root = mkdtempSync(join(tmpdir(), "writers-"));
        const backup = join(root, "cli-1");
        mkdirSync(backup);
        const edited = join(root, "note.md");
        writeFileSync(edited, "after\n");
        writeFileSync(join(backup, "note.md.orig"), "before\n");
        writeFileSync(
            join(backup, "fable-replace-manifest.json"),
            SafeJSON.stringify({ entries: [{ original: edited, stored: "note.md.orig" }] })
        );
        const now = Date.now();
        const line = (offset: number, session?: string) =>
            SafeJSON.stringify({
                ts: new Date(now - offset).toISOString(),
                kind: "run",
                outcome: "ok",
                ...(session ? { session } : {}),
                backupDir: backup,
            });
        const journal = join(root, "journal.jsonl");

        try {
            writeFileSync(journal, `${line(2500, "s1")}\n`);
            expect(writerChanges({ since: now - 2000, now, sessionId: "s1", journal })).toEqual([]);

            writeFileSync(journal, `${line(500)}\n`);
            expect(writerChanges({ since: now - 2000, now, sessionId: "s1", journal })).toEqual([]);
            expect(writerChanges({ since: now - 2000, now, sessionId: undefined, journal })).toHaveLength(1);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("a run whose manifest does not parse is skipped, and the runs after it still count", () => {
        const root = mkdtempSync(join(tmpdir(), "writers-"));
        const broken = join(root, "cli-1");
        const good = join(root, "cli-2");
        mkdirSync(broken);
        mkdirSync(good);
        const edited = join(root, "note.md");
        writeFileSync(edited, "after\n");
        writeFileSync(join(broken, "fable-replace-manifest.json"), "{torn");
        writeFileSync(join(good, "note.md.orig"), "before\n");
        writeFileSync(
            join(good, "fable-replace-manifest.json"),
            SafeJSON.stringify({ entries: [{ original: edited, stored: "note.md.orig" }] })
        );
        const now = Date.now();
        const line = (offset: number, backupDir: string) =>
            SafeJSON.stringify({
                ts: new Date(now - offset).toISOString(),
                kind: "run",
                outcome: "ok",
                session: "s1",
                backupDir,
            });
        const journal = join(root, "journal.jsonl");
        writeFileSync(journal, `${[line(500, broken), line(300, good)].join("\n")}\n`);

        try {
            expect(writerChanges({ since: now - 2000, now, sessionId: "s1", journal })).toEqual([
                { path: edited, before: join(good, "note.md.orig"), deleted: false },
            ]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("returns this session's files from runs inside the call, with the backup copy as the before-state", () => {
        const root = mkdtempSync(join(tmpdir(), "writers-"));
        const backup = join(root, "cli-1");
        mkdirSync(backup);
        const edited = join(root, "note.md");
        const created = join(root, "new.md");
        writeFileSync(edited, "after\n");
        writeFileSync(created, "fresh\n");
        writeFileSync(join(backup, "note.md.orig"), "before\n");
        writeFileSync(
            join(backup, "fable-replace-manifest.json"),
            SafeJSON.stringify({
                entries: [
                    { original: edited, stored: "note.md.orig" },
                    { original: created, stored: null },
                ],
            })
        );
        const now = Date.now();
        const line = (offset: number, outcome: string, session: string) =>
            SafeJSON.stringify({
                ts: new Date(now - offset).toISOString(),
                kind: "run",
                outcome,
                session,
                backupDir: backup,
            });
        const journal = join(root, "journal.jsonl");
        writeFileSync(
            journal,
            [
                line(60_000, "ok", "s1"),
                line(500, "ok", "other"),
                line(400, "miss", "s1"),
                "{torn",
                line(300, "ok", "s1"),
            ].join("\n") + "\n"
        );

        try {
            expect(writerChanges({ since: now - 2000, now, sessionId: "s1", journal })).toEqual([
                { path: edited, before: join(backup, "note.md.orig"), deleted: false },
                { path: created, before: null, deleted: false },
            ]);
            expect(writerChanges({ since: now - 2000, now, sessionId: "nobody", journal })).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("characterization: what one call shows, logs and attributes", () => {
    // Pinned on f8cb4f9f1, before the hooks' `git status` changed how it reads the tree. Every
    // field a user or a log sees is here: the pre phase's result, the decision, its reason, the
    // message, the files and the others, and each change-log row with its before-state bytes.
    // A change to HOW the status is read must leave every snapshot below as it is. They pin the
    // `classic` look, which must stay byte for byte; the Claude themes have their own cases.
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, theme: "classic" as const },
    };
    const session = "gt-diff-char";
    let main: string;
    let second: string;
    let turn = 0;

    const run = (root: string, args: string[]) =>
        spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: process.env });
    const write = (root: string, name: string, body: string) => {
        mkdirSync(join(root, name, ".."), { recursive: true });
        writeFileSync(join(root, name), body);
    };

    function normalize(text: string): string {
        return stripAnsi(text)
            .replaceAll(main, "<main>")
            .replaceAll(second, "<second>")
            .replaceAll(basename(main), "<main-name>")
            .replace(/\b[0-9a-f]{40}\b|\b[0-9a-f]{7}\b/g, "<sha>");
    }

    interface Observed {
        pre: { roots: string[]; captured: number; named: number; skipped: string[] };
        decision: string;
        reason: string;
        files: string[];
        others: string[];
        message: string | null;
        log: Array<{ path: string; deleted: boolean; from: string; before: string | null }>;
    }

    /** One tool call: the pre phase, what the command does, the post phase, and everything it put out. */
    function call(command: string, act: () => void, cwd = main): Observed {
        turn += 1;

        const current = payload({ sessionId: session, toolUseId: `char-${turn}`, cwd, command });
        const pre: CaptureResult = capturePre(current, plain.diff);

        act();

        let log: Observed["log"] = [];
        const decision: DiffDecision = runDiffPost({
            payload: current,
            config: plain,
            record: (_payload, captures) => {
                // The capture directory is gone once the post phase returns, so the bytes are read here.
                log = captures.map((item) => ({
                    path: normalize(item.path),
                    deleted: item.deleted,
                    from: item.before ? "copy" : item.gitBase ? `git ${normalize(item.gitBase.base)}` : "none",
                    before: capturedBefore(item).after?.toString("utf8") ?? null,
                }));
            },
        });

        return {
            pre: {
                roots: pre.roots.map(normalize),
                captured: pre.captured,
                named: pre.named,
                skipped: pre.skipped.map(normalize),
            },
            decision: decision.decision,
            reason: normalize(decision.reason),
            files: decision.files.map(normalize),
            others: (decision.others ?? []).map(normalize),
            message: decision.message === undefined ? null : normalize(decision.message),
            log,
        };
    }

    beforeAll(() => {
        main = realpathSync(mkdtempSync(join(tmpdir(), "gt-char-main-")));
        second = realpathSync(mkdtempSync(join(tmpdir(), "gt-char-second-")));

        for (const root of [main, second]) {
            run(root, ["init", "-q", "-b", "master"]);
            run(root, ["config", "user.email", "probe@local"]);
            run(root, ["config", "user.name", "probe"]);
        }

        write(main, "tracked.ts", "one\ntwo\nthree\n");
        write(main, "dirty.ts", "alpha\nbravo\ncharlie\n");
        write(main, "doomed.ts", "keep\nme\n");
        write(main, "with space.ts", "space\nbefore\n");
        write(main, "žluťoučký.ts", "kůň\npřed\n");
        write(main, ".gitignore", "build/\n");
        write(main, "build/log.txt", "old log\n");
        run(main, ["add", "-A"]);
        run(main, ["commit", "-qm", "init"]);
        run(main, ["checkout", "-qb", "topic"]);
        write(main, "topic.md", "topic work\n");
        run(main, ["add", "-A"]);
        run(main, ["commit", "-qm", "topic"]);
        run(main, ["checkout", "-q", "master"]);

        write(second, "other.ts", "first\nsecond\n");
        run(second, ["add", "-A"]);
        run(second, ["commit", "-qm", "init"]);
    });

    afterEach(() => {
        // Each case starts from a clean tree. `clean` without `-x` keeps the ignored `build/`.
        for (const root of [main, second]) {
            run(root, ["checkout", "-q", "--", "."]);
            run(root, ["clean", "-fdq"]);
        }
    });

    afterAll(() => {
        rmSync(main, { recursive: true, force: true });
        rmSync(second, { recursive: true, force: true });
        rmSync(sessionDir("claude", session), { recursive: true, force: true });
    });

    it("an edit to a clean tracked file", () => {
        expect(call("bun run fmt", () => write(main, "tracked.ts", "one\nTWO\nthree\n"))).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/tracked.ts",
            ],
            "log": [
              {
                "before": 
          "one
          two
          three
          "
          ,
                "deleted": false,
                "from": "git HEAD",
                "path": "<main>/tracked.ts",
              },
            ],
            "message": 
          "Updated <main>/tracked.ts (+1 -1)
               1  one
                 -two
               2 +TWO
               3  three"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("a new untracked file, and one inside a new directory", () => {
        expect(
            call("bun run gen", () => {
                write(main, "fresh.ts", "brand\nnew\n");
                write(main, "gen/out.ts", "generated\n");
            })
        ).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/fresh.ts",
              "<main>/gen/out.ts",
            ],
            "log": [
              {
                "before": null,
                "deleted": false,
                "from": "none",
                "path": "<main>/fresh.ts",
              },
              {
                "before": null,
                "deleted": false,
                "from": "none",
                "path": "<main>/gen/out.ts",
              },
            ],
            "message": 
          "Added <main>/fresh.ts (+2 -0)
               1 +brand
               2 +new

          Added <main>/gen/out.ts (+1 -0)
               1 +generated"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("a deletion, then the next call while git still reports it", () => {
        const removing = call("bun run prune", () => rmSync(join(main, "doomed.ts")));
        const later = call("bun run fmt", () => undefined);

        expect({ removing, later }).toMatchInlineSnapshot(`
          {
            "later": {
              "decision": "silent",
              "files": [],
              "log": [],
              "message": null,
              "others": [],
              "pre": {
                "captured": 0,
                "named": 0,
                "roots": [
                  "<main>",
                ],
                "skipped": [],
              },
              "reason": "1 deletion(s) had already happened before this command began",
            },
            "removing": {
              "decision": "emitted",
              "files": [
                "<main>/doomed.ts",
              ],
              "log": [
                {
                  "before": 
          "keep
          me
          "
          ,
                  "deleted": true,
                  "from": "git HEAD",
                  "path": "<main>/doomed.ts",
                },
              ],
              "message": 
          "Deleted <main>/doomed.ts (+0 -2)
                 -keep
                 -me"
          ,
              "others": [],
              "pre": {
                "captured": 0,
                "named": 0,
                "roots": [
                  "<main>",
                ],
                "skipped": [],
              },
              "reason": "rendered a diff the harness did not",
            },
          }
        `);
    });

    it("an edit to a tracked file and to an untracked file that were already dirty", () => {
        write(main, "dirty.ts", "alpha\nBRAVO-BEFORE\ncharlie\n");
        write(main, "notes.md", "note\nbefore\n");

        expect(
            call("bun run fmt", () => {
                write(main, "dirty.ts", "alpha\nBRAVO-BEFORE\ncharlie\nDELTA-AFTER\n");
                write(main, "notes.md", "note\nbefore\nafter\n");
            })
        ).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/dirty.ts",
              "<main>/notes.md",
            ],
            "log": [
              {
                "before": 
          "alpha
          BRAVO-BEFORE
          charlie
          "
          ,
                "deleted": false,
                "from": "copy",
                "path": "<main>/dirty.ts",
              },
              {
                "before": 
          "note
          before
          "
          ,
                "deleted": false,
                "from": "copy",
                "path": "<main>/notes.md",
              },
            ],
            "message": 
          "Updated <main>/dirty.ts (+1 -0)
               1  alpha
               2  BRAVO-BEFORE
               3  charlie
               4 +DELTA-AFTER

          Updated <main>/notes.md (+1 -0)
               1  note
               2  before
               3 +after"
          ,
            "others": [],
            "pre": {
              "captured": 2,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("a command that works in a second repository root as well", () => {
        expect(
            call(`bun run fmt && cd ${second} && bun run fmt`, () => {
                write(main, "tracked.ts", "one\ntwo\nTHREE\n");
                write(second, "other.ts", "first\nSECOND\n");
            })
        ).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/tracked.ts",
              "<second>/other.ts",
            ],
            "log": [
              {
                "before": 
          "one
          two
          three
          "
          ,
                "deleted": false,
                "from": "git HEAD",
                "path": "<main>/tracked.ts",
              },
              {
                "before": 
          "first
          second
          "
          ,
                "deleted": false,
                "from": "git HEAD",
                "path": "<second>/other.ts",
              },
            ],
            "message": 
          "Updated <main>/tracked.ts (+1 -1)
               1  one
               2  two
                 -three
               3 +THREE

          Updated <second>/other.ts (+1 -1)
               1  first
                 -second
               2 +SECOND"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
                "<second>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("a read-only command while another writer changes a tracked file", () => {
        expect(
            call("rg needle tracked.ts", () => write(main, "tracked.ts", "one\nWRITER\nthree\n"))
        ).toMatchInlineSnapshot(`
          {
            "decision": "silent",
            "files": [],
            "log": [],
            "message": null,
            "others": [
              "<main>/tracked.ts",
            ],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "1 changed file(s) were not attributable to this session",
          }
        `);
    });

    it("paths with a space and with non-ASCII letters", () => {
        expect(
            call("bun run fmt", () => {
                write(main, "with space.ts", "space\nAFTER\n");
                write(main, "žluťoučký.ts", "kůň\npo\n");
                write(main, "nový adresář/poznámka.md", "nová\n");
            })
        ).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/with space.ts",
              "<main>/žluťoučký.ts",
              "<main>/nový adresář/poznámka.md",
            ],
            "log": [
              {
                "before": 
          "space
          before
          "
          ,
                "deleted": false,
                "from": "git HEAD",
                "path": "<main>/with space.ts",
              },
              {
                "before": 
          "kůň
          před
          "
          ,
                "deleted": false,
                "from": "git HEAD",
                "path": "<main>/žluťoučký.ts",
              },
              {
                "before": null,
                "deleted": false,
                "from": "none",
                "path": "<main>/nový adresář/poznámka.md",
              },
            ],
            "message": 
          "Updated <main>/with space.ts (+1 -1)
               1  space
                 -before
               2 +AFTER

          Updated <main>/žluťoučký.ts (+1 -1)
               1  kůň
                 -před
               2 +po

          Added <main>/nový adresář/poznámka.md (+1 -0)
               1 +nová"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("files under an ignored directory, one named by the command and one not", () => {
        expect(
            call("bun run build > build/log.txt", () => {
                write(main, "build/log.txt", "new log\n");
                write(main, "build/out.js", "bundle\n");
            })
        ).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/build/log.txt",
            ],
            "log": [
              {
                "before": 
          "old log
          "
          ,
                "deleted": false,
                "from": "copy",
                "path": "<main>/build/log.txt",
              },
            ],
            "message": 
          "Updated <main>/build/log.txt (+1 -1)
                 -old log
               1 +new log"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 1,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("a command that edits and commits", () => {
        const observed = call("git commit -qam wip", () => {
            write(main, "tracked.ts", "one\nCOMMITTED\nthree\n");
            run(main, ["commit", "-qam", "wip"]);
        });

        run(main, ["reset", "-q", "--hard", "HEAD~1"]);
        expect(observed).toMatchInlineSnapshot(`
          {
            "decision": "emitted",
            "files": [
              "<main>/tracked.ts",
            ],
            "log": [
              {
                "before": 
          "one
          two
          three
          "
          ,
                "deleted": false,
                "from": "git <sha>",
                "path": "<main>/tracked.ts",
              },
            ],
            "message": 
          "Updated <main>/tracked.ts (+1 -1)
               1  one
                 -two
               2 +COMMITTED
               3  three"
          ,
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "rendered a diff the harness did not",
          }
        `);
    });

    it("the status never starts git's threaded index preload, which costs three times the CPU for the same answer", () => {
        // GIT_TRACE2_PERF appends, so the trace goes into a folder this test owns: a stale file could hold lines.
        const traceDir = mkdtempSync(join(tmpdir(), "gt-status-trace-"));
        const trace = join(traceDir, "trace.log");
        const saved = { perf: process.env.GIT_TRACE2_PERF, force: process.env.GIT_TEST_PRELOAD_INDEX };

        process.env.GIT_TRACE2_PERF = trace;
        // git starts preload threads only past 1000 index entries; this starts two for an index of more than one.
        process.env.GIT_TEST_PRELOAD_INDEX = "1";

        try {
            statusEntries(main);
        } finally {
            for (const [key, value] of [
                ["GIT_TRACE2_PERF", saved.perf],
                ["GIT_TEST_PRELOAD_INDEX", saved.force],
            ] as const) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }

        const text = readFileSync(trace, "utf8");

        rmSync(traceDir, { recursive: true, force: true });
        // The positive control: the trace did record this status refreshing the index.
        expect(text).toContain("label:refresh");
        expect(text.split("\n").filter((line) => line.includes("label:preload"))).toEqual([]);
    });

    it("a checkout that moves HEAD to another branch", () => {
        const observed = call("git checkout topic", () => run(main, ["checkout", "-q", "topic"]));

        run(main, ["checkout", "-q", "master"]);
        expect(observed).toMatchInlineSnapshot(`
          {
            "decision": "noted",
            "files": [],
            "log": [],
            "message": "git checkout moved HEAD in <main-name> (<sha> to <sha>): 1 file(s) came with it, no diff shown",
            "others": [],
            "pre": {
              "captured": 0,
              "named": 0,
              "roots": [
                "<main>",
              ],
              "skipped": [],
            },
            "reason": "no change since this command began",
          }
        `);
    });
});

describe("the claude theme: Claude Code's own Bash diff, drawn by the hook", () => {
    const palette = resolvePalette("claude-dark");
    const quiet = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 };

    if (!palette) {
        throw new Error("claude-dark has a palette");
    }

    it("reads a legacy theme only when settings.json has no theme key", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-claude-theme-"));
        const light = "\u001b[48;2;220;255;220m";

        try {
            await env.testing.withOverrides({ CLAUDE_CONFIG_DIR: dir }, () => {
                writeFileSync(join(dir, ".claude.json"), SafeJSON.stringify({ theme: "light" }));
                expect(resolvePalette("claude")?.added).toBe(light);

                writeFileSync(join(dir, "settings.json"), SafeJSON.stringify({ theme: "dark" }));
                expect(resolvePalette("claude")).toEqual(palette);

                writeFileSync(join(dir, "settings.json"), SafeJSON.stringify({ theme: 1 }));
                expect(resolvePalette("claude")).toEqual(palette);

                writeFileSync(join(dir, "settings.json"), "{");
                expect(resolvePalette("claude")?.added).toBe(light);

                writeFileSync(join(dir, "settings.json"), SafeJSON.stringify({ model: "keep" }));
                expect(resolvePalette("claude")?.added).toBe(light);
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("follows Claude Code's theme setting, reads an unknown one as dark, and classic has none", () => {
        expect(resolvePalette("claude", () => "light")?.added).toBe("\u001b[48;2;220;255;220m");
        // Claude Code's diff rows, not its theme's `diffAdded`: near black in dark.
        expect(palette.added).toBe("\u001b[48;2;2;40;0m");
        expect(resolvePalette("claude", () => "a-theme-from-the-future")).toEqual(palette);
        expect(resolvePalette("claude", () => undefined)).toEqual(palette);
        expect(resolvePalette("classic")).toBeNull();
    });

    it("numbers a removed row with its OLD line, bands both rows and marks the changed word", () => {
        const patch = ["@@ -10,3 +10,3 @@", " keep", "-const total = 1;", "+const total = 2;", " keep"].join("\n");
        const rendered = renderPatch(patch, palette);

        expect(rendered.body.map((line) => stripAnsi(line.text))).toEqual([
            "    10  keep",
            "    11 -const total = 1;",
            "    11 +const total = 2;",
            "    12  keep",
        ]);
        expect(rendered.body[1]?.text.startsWith(palette.removed)).toBe(true);
        expect(rendered.body[2]?.text).toContain(`${palette.addedWord}2${palette.added}`);
    });

    it("highlights whole words, and nothing when the rows share too little", () => {
        expect(wordSpans("value = fooBar(x)", "value = fooBaz(x)")).toEqual({ before: [8, 14], after: [8, 14] });
        expect(wordSpans("alpha", "omega zeta")).toBeNull();
    });

    it("fills a changed row to the terminal width only once every changed line fits", () => {
        const patch = ["@@ -1,2 +1,2 @@", "-old line", "+new line", " same"].join("\n");
        const themed = (width: number): DiffBlock => {
            const rendered = renderPatch(patch, palette);

            return {
                head: "head",
                body: rendered.body,
                dress: themedDress({ palette, path: "x.ts", width }),
            };
        };
        const budget = (bytes: number) => ({ ...quiet, fill: "terminal" as const, maxMessageChars: bytes });
        const rows = (message: string) =>
            message.split("\n").filter((line) => /[+-](old|new) line/.test(stripAnsi(line)));

        const roomy = rows(assembleMessage([themed(60)], budget(100_000)));
        expect(roomy.map((line) => Bun.stringWidth(stripAnsi(line)))).toEqual([60, 60]);

        // Room for the content and the reserved elision footer (about 40 bytes), not for a fill
        // (about 43 bytes a row): both rows print, neither is filled.
        const plainBytes = Buffer.byteLength(assembleMessage([themed(0)], budget(100_000)));
        const tight = rows(assembleMessage([themed(60)], budget(plainBytes + 50)));
        expect(tight).toHaveLength(2);
        expect(tight.every((line) => Bun.stringWidth(stripAnsi(line)) < 60)).toBe(true);
    });

    it("fills the changed rows of a block to its widest row by default, so a narrower pane does not wrap them", () => {
        const patch = ["@@ -1,2 +1,2 @@", "-old line that is long", "+new", " same"].join("\n");
        const rendered = renderPatch(patch, palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "x.ts", width: 120 }),
        };
        const message = assembleMessage([block], { ...quiet, maxMessageChars: 100_000 });
        const widths = message
            .split("\n")
            .filter((line) => /[+-](old|new)/.test(stripAnsi(line)))
            .map((line) => Bun.stringWidth(stripAnsi(line)));

        expect(DEFAULT_HOOKS_CONFIG.diff.fill).toBe("block");
        expect(widths).toHaveLength(2);
        expect(widths[0]).toBe(widths[1]);
        expect(widths[0]).toBeLessThan(40);
    });

    it("stops a block fill at fillMax, so one long changed row cannot widen every row to the pane", () => {
        const long = `-old ${"x".repeat(95)}`;
        const patch = ["@@ -1,3 +1,3 @@", long, "-short one", "+short two", " same"].join("\n");
        const rendered = renderPatch(patch, palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "x.ts", width: 120 }),
        };
        const shown = (fillMax: number) =>
            assembleMessage([block], { ...quiet, fillMax, maxMessageChars: 100_000 })
                .split("\n")
                .map((line) => stripAnsi(line))
                .filter((line) => /short (one|two)/.test(line))
                .map((line) => Bun.stringWidth(line));

        expect(DEFAULT_HOOKS_CONFIG.diff.fillMax).toBe(72);
        expect(shown(72)).toEqual([72, 72]);
        // 0 lifts the limit: the short rows reach the long row's width, as before.
        expect(shown(0).every((width) => width > 100)).toBe(true);
    });

    it("wraps a long row under its own content, band and colour carried onto every part", () => {
        const long = `const message = "${"x".repeat(50)}";`;
        const patch = ["@@ -1,1 +1,1 @@", "-const message = 1;", `+${long}`].join("\n");
        const rendered = renderPatch(patch, palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "x.ts", width: 40 }),
        };
        const rows = assembleMessage([block], { ...quiet, maxMessageChars: 100_000 })
            .split("\n")
            .slice(2);

        expect(rows.map((row) => Bun.stringWidth(stripAnsi(row)))).toEqual([40, 40, 40]);
        // The parts after the first are indented under the content, not started at column 0.
        expect(stripAnsi(rows[1] ?? "")).toBe(`${" ".repeat(8)}${"x".repeat(32)}`);
        expect(stripAnsi(rows[2] ?? "")).toMatch(/^ {8}x+";\s*$/);
        expect(rows.every((row) => row.startsWith(palette.added) || row.startsWith(palette.removed))).toBe(true);
    });

    it("writes a colour only where the visible text needs a new one, and never a full reset", () => {
        const pink = "\u001b[38;5;197m";
        const white = "\u001b[38;5;231m";
        const bat = `${pink}const\u001b[0m${white} \u001b[0m${white}total\u001b[0m${white} \u001b[0m${white}=\u001b[0m\u001b[1m${pink}x\u001b[0m`;
        const compact = compactColour(bat);

        expect(stripAnsi(compact)).toBe(stripAnsi(bat));
        expect(compact).toBe(`${pink}const ${white}total =\u001b[1m${pink}x\u001b[22;23;24m\u001b[39m`);
        expect(compact).not.toContain("\u001b[0m");
    });

    it("keeps the context rows right around a change before any other context", () => {
        const patch = ["@@ -1,7 +1,7 @@", " alpha", " bravo", " charlie", "-old", "+new", " delta", " echo"].join("\n");
        const rendered = renderPatch(patch, palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "x.txt", width: 0 }),
        };
        // The two changed rows and their two neighbours fit; the outer context does not.
        const budget = 4 + 60 + 4 * 40;
        const shown = stripAnsi(assembleMessage([block], { ...quiet, maxMessageChars: budget }));

        expect(shown).toContain("charlie");
        expect(shown).toContain("delta");
        expect(shown).not.toContain("alpha");
    });

    it("colours every themed row from the start, in 256 colours by default", () => {
        const rendered = renderPatch(["@@ -1,1 +1,1 @@", "-const a = 1;", "+const a = 2;"].join("\n"), palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "x.ts", width: 0 }),
        };
        const message = assembleMessage([block], { ...DEFAULT_HOOKS_CONFIG.diff, maxMessageChars: 100_000 });

        expect(DEFAULT_HOOKS_CONFIG.diff.highlight).toBe("256");
        expect(message).toContain("\u001b[38;5;");
        expect(message).not.toContain("\u001b[0m\u001b[38;");
    });

    it("keeps a colour that a cut splits across two rows", () => {
        const rows = wrapVisible("\u001b[38;2;1;2;3mabcdef\u001b[39m", 4);

        expect(rows.map((row) => row.width)).toEqual([4, 2]);
        expect(rows[1]?.text.startsWith("\u001b[38;2;1;2;3m")).toBe(true);
    });

    it("fits a long path to the header by cutting folders from the left", () => {
        expect(fitPath("/tmp/cc/project/session/worktrees/kit/src/Flow/Support/Window.swift", 30)).toBe(
            "…/Flow/Support/Window.swift"
        );
        expect(fitPath("src/a.ts", 30)).toBe("src/a.ts");
        expect(fitPath("src/a.ts", 0)).toBe("src/a.ts");
    });

    it("bands nothing in an ansi theme, the way Claude Code colours only the markers there", () => {
        const ansi = resolvePalette("claude-dark-ansi");
        const rendered = renderPatch(["@@ -1,1 +1,1 @@", "-old", "+new"].join("\n"), ansi);

        expect(rendered.body[1]?.text).toContain("\u001b[92m+");
        expect(rendered.body[1]?.text).not.toContain("\u001b[48;");
    });

    it("puts a file past maxFiles into the full diff, not only its path", () => {
        const current = begin(
            { command: "perl -pi -e 1 overflow-a.ts overflow-b.ts", toolUseId: `call-overflow-${calls}` },
            quiet
        );

        writeFileSync(join(repo, "overflow-a.ts"), "alpha\n");
        writeFileSync(join(repo, "overflow-b.ts"), "bravo\n");

        const decision = runDiffPost({
            payload: current,
            config: {
                ...DEFAULT_HOOKS_CONFIG,
                diff: { ...quiet, maxFiles: 1, fullDiff: "path" },
            },
        });
        const path = decision.stats?.fullDiff ?? "";

        try {
            const text = readFileSync(path, "utf8");

            expect(decision.files).toHaveLength(1);
            expect(text).toContain("+alpha");
            expect(text).toContain("+bravo");
            expect(text).not.toContain("## Changed, past the file cap");
        } finally {
            rmSync(join(repo, "overflow-a.ts"), { force: true });
            rmSync(join(repo, "overflow-b.ts"), { force: true });
            rmSync(path, { force: true });
        }
    });

    it("names no file past maxFiles that the call left as it found it, though it was written in the call's second", () => {
        // 🛑 The stamp is whole seconds, so a dirty file written in the same second just BEFORE the call passes
        // the mtime filter. The render path drops it on its empty patch; the overflow named it as changed. CI
        // failed this way on every run (2026-11-02): a file an earlier test wrote 730 ms before the call.
        const stale = join(repo, "window-stale.ts");
        const first = join(repo, "window-a.ts");
        const second = join(repo, "window-b.ts");
        let path = "";

        writeFileSync(stale, "written before the call\n");

        try {
            const current = begin(
                { command: "perl -pi -e 1 window-a.ts window-b.ts", toolUseId: `call-window-${calls}` },
                quiet
            );
            const dir = callDir(current.harness, current.sessionId ?? "", current.toolUseId ?? "");
            const stamp = Number(readFileSync(join(dir, "stamp"), "utf8"));

            // Written at the very start of the call's own second, and the call began later in it.
            utimesSync(stale, stamp, stamp);
            writeFileSync(first, "alpha\n");
            writeFileSync(second, "bravo\n");

            // The positive control: the window admits the stale file, so only the hook keeps it out of the note.
            const admitted = changedFiles({ root: repo, since: stamp * 1000, config: quiet }).map((file) => file.path);

            expect(admitted).toContain(stale);

            const decision = runDiffPost({
                payload: current,
                config: {
                    ...DEFAULT_HOOKS_CONFIG,
                    diff: { ...quiet, maxFiles: 1, fullDiff: "path" },
                },
            });
            path = decision.stats?.fullDiff ?? "";
            const text = readFileSync(path, "utf8");

            expect(decision.files).toHaveLength(1);
            expect(text).toContain("+bravo");
            expect(text).not.toContain("window-stale.ts");
            expect(decision.message).toContain("1 more changed file(s) past diff.maxFiles 1");
        } finally {
            for (const file of [stale, first, second, path].filter(Boolean)) {
                rmSync(file, { force: true });
            }
        }
    });

    it("stops taking overflow patches at three times maxFiles, and names the files past that", () => {
        const names = ["a", "b", "c", "d", "e"].map((letter) => `bound-${letter}.ts`);
        const current = begin(
            { command: `perl -pi -e 1 ${names.join(" ")}`, toolUseId: `call-overflow-bound-${calls}` },
            quiet
        );

        for (const name of names) {
            writeFileSync(join(repo, name), `body of ${name}\n`);
        }

        const decision = runDiffPost({
            payload: current,
            config: {
                ...DEFAULT_HOOKS_CONFIG,
                diff: { ...quiet, maxFiles: 1, fullDiff: "path" },
            },
        });
        const path = decision.stats?.fullDiff ?? "";

        try {
            const text = readFileSync(path, "utf8");
            const patched = names.filter((name) => text.includes(`+body of ${name}`));

            expect(decision.files).toHaveLength(1);
            // One rendered block plus three overflow patches; the fifth file is named only.
            expect(patched).toHaveLength(4);
            expect(text).toContain("## Changed, past the file cap");
        } finally {
            for (const name of names) {
                rmSync(join(repo, name), { force: true });
            }

            rmSync(path, { force: true });
        }
    });

    it("links the full diff when the budget cuts lines, and the file holds every line", () => {
        const long = Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n");
        const current = begin({ command: "perl -pi -e 1 big.ts", toolUseId: `call-full-${calls}` }, quiet);
        writeFileSync(join(repo, "big.ts"), `${long}\n`);
        const decision = runDiffPost({
            payload: current,
            config: {
                ...DEFAULT_HOOKS_CONFIG,
                diff: { ...quiet, maxMessageChars: 900, fullDiff: "path" },
            },
        });
        const path = decision.stats?.fullDiff ?? "";

        try {
            expect(decision.stats?.elided).toBeGreaterThan(0);
            expect(stripAnsi(decision.message ?? "")).toContain(`Full diff: ${path}`);
            expect((decision.message ?? "").length).toBeLessThanOrEqual(900);
            expect(readFileSync(path, "utf8")).toContain("+line 79");
            // The message showed the diff, so the note's name keeps any copy of the full-diff mod from drawing it too.
            expect(basename(path)).toEndWith(".hook.md");
        } finally {
            rmSync(join(repo, "big.ts"), { force: true });
            rmSync(path, { force: true });
        }
    });

    it("leaves a small diff to the full-diff mod: the note holds it and the message is empty", () => {
        const current = begin({ command: "perl -pi -e 1 small.ts", toolUseId: `call-mod-${calls}` }, quiet);
        writeFileSync(join(repo, "small.ts"), "one\ntwo\n");
        const decision = runDiffPost({
            payload: current,
            config: { ...DEFAULT_HOOKS_CONFIG, diff: { ...quiet, fullDiff: "path" } },
            drawnByMod: true,
        });
        const path = decision.stats?.fullDiff ?? "";

        try {
            expect(decision.decision).toBe("silent");
            expect(decision.message).toBeUndefined();
            expect(decision.files).toEqual([join(repo, "small.ts")]);
            expect(readFileSync(path, "utf8")).toContain("+two");
            expect(basename(path)).toMatch(/^call-mod-\d+\.md$/);
        } finally {
            rmSync(join(repo, "small.ts"), { force: true });
            rmSync(path, { force: true });
        }
    });

    it("leaves a file past the mod's budget to the mod, which names it beside the link: the message holds neither", () => {
        const current = begin(
            { command: "perl -pi -e 1 a-drawn.ts b-past.ts", toolUseId: `call-mod-past-${calls}` },
            quiet
        );
        writeFileSync(join(repo, "a-drawn.ts"), "one\ntwo\n");
        writeFileSync(
            join(repo, "b-past.ts"),
            `${Array.from({ length: 4_000 }, (_, i) => `row ${i} ${"y".repeat(20)}`).join("\n")}\n`
        );
        const decision = runDiffPost({
            payload: current,
            config: { ...DEFAULT_HOOKS_CONFIG, diff: { ...quiet, fullDiff: "path" } },
            drawnByMod: true,
        });
        const path = decision.stats?.fullDiff ?? "";

        try {
            // The message named the file and linked the note while the mod's line under the row linked it again; the
            // mod names it from the note, where it keeps its counts.
            expect(decision.decision).toBe("silent");
            expect(decision.message).toBeUndefined();
            expect(readFileSync(path, "utf8")).toContain("b-past.ts (+4000 -0)");
        } finally {
            rmSync(join(repo, "a-drawn.ts"), { force: true });
            rmSync(join(repo, "b-past.ts"), { force: true });
            rmSync(path, { force: true });
        }
    });

    it("keeps the header of a file the mod cannot draw: an empty file deleted has no hunk", () => {
        writeFileSync(join(repo, "empty-gone.txt"), "");
        git(["add", "empty-gone.txt"]);
        git(["commit", "-qm", "empty file"]);

        const current = begin({ command: "rm empty-gone.txt", toolUseId: `call-mod-empty-${calls}` }, quiet);
        rmSync(join(repo, "empty-gone.txt"));
        const decision = runDiffPost({
            payload: current,
            config: { ...DEFAULT_HOOKS_CONFIG, diff: { ...quiet, fullDiff: "path" } },
            drawnByMod: true,
        });

        try {
            expect(decision.decision).toBe("noted");
            expect(stripAnsi(decision.message ?? "")).toContain("empty-gone.txt");
        } finally {
            git(["commit", "-qam", "empty file gone"]);
            rmSync(decision.stats?.fullDiff ?? "", { force: true });
        }
    });

    it("reads a missing file as empty and an unreadable one as null, which the patch masks as a jar", () => {
        const folder = mkdtempSync(join(tmpdir(), "read-head-"));
        try {
            expect(readHead(join(folder, "never-written.json"))).toBe("");
            // A folder is not a regular file and is never opened: not proven harmless.
            expect(readHead(folder)).toBeNull();
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it("reads a symlink as its link text, as git diffs it, and never opens the file it points to", () => {
        const folder = mkdtempSync(join(tmpdir(), "read-head-link-"));
        const target = join(folder, "outside.txt");

        writeFileSync(target, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
        symlinkSync(target, join(folder, "link"));
        symlinkSync(join(folder, "nowhere"), join(folder, "dangling"));

        try {
            expect(readHead(join(folder, "link"))).toBe(target);
            // A dangling link is still a link with text, not a deleted side.
            expect(readHead(join(folder, "dangling"))).toBe(join(folder, "nowhere"));
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it("leaves the diff to the mod only in the session the mod announced", () => {
        expect(modLoadedIn({ sessionId: "s-1", announced: "s-1" })).toBe(true);
        // A session started before `mods watch` never loaded the mod: no mark, the hook draws.
        expect(modLoadedIn({ sessionId: "s-1" })).toBe(false);
        // A nested session inherits its parent's mark.
        expect(modLoadedIn({ sessionId: "s-2", announced: "s-1" })).toBe(false);
        expect(modLoadedIn({ announced: "s-1" })).toBe(false);
        expect(modLoadedIn({ sessionId: "", announced: "" })).toBe(false);
    });

    it("lets the mod draw only for Claude, with mods.fullDiff on, a note to read and the plugin enabled", () => {
        const on = { ...DEFAULT_HOOKS_CONFIG, mods: { ...DEFAULT_HOOKS_CONFIG.mods, fullDiff: true } };

        const yes = () => true;
        expect(modDrawsDiffs({ config: on, harness: "claude", isEnabled: yes })).toBe(true);
        expect(modDrawsDiffs({ config: on, harness: "claude", isEnabled: () => false })).toBe(false);
        expect(modDrawsDiffs({ config: on, harness: "codex", isEnabled: yes })).toBe(false);
        expect(
            modDrawsDiffs({
                config: { ...on, mods: { ...on.mods, diff: { ...on.mods.diff, fullDiff: false } } },
                harness: "claude",
                isEnabled: yes,
            })
        ).toBe(false);
        expect(
            modDrawsDiffs({
                config: { ...on, diff: { ...on.diff, fullDiff: "off" } },
                harness: "claude",
                isEnabled: yes,
            })
        ).toBe(false);
        // The session id reaches the check, which asks whether the mod announced this very session.
        expect(
            modDrawsDiffs({ config: on, harness: "claude", sessionId: "s-1", isEnabled: (id) => id === "s-1" })
        ).toBe(true);
        // A code-mode script's shell call is left to the mod only in a session where the mod marked that script calls
        // draw as rows; the mod sets that mark with its session mark, so it exists from the session's first script on.
        // Without the mark (a mod older than it) the hook shows its diff (session a1523c66, 2026-11-24: a fable-replace
        // sweep of 8 files was logged "the full-diff mod draws the diff" and nothing drew it).
        expect(modDrawsDiffs({ config: on, harness: "claude", toolUseId: "repl_0f3c2a9e-1", isEnabled: yes })).toBe(
            false
        );
        // With the mark, the mod draws it under the script call's own row, folded like a Bash call's (session a1523c66,
        // 2026-11-25: a fable-replace run in a REPL script printed the hook's text diff under that row).
        expect(
            modDrawsDiffs({
                config: on,
                harness: "claude",
                sessionId: "s-1",
                toolUseId: "repl_0f3c2a9e-1",
                isEnabled: yes,
                scriptRows: (id) => id === "s-1",
            })
        ).toBe(true);
        expect(
            modDrawsDiffs({
                config: on,
                harness: "claude",
                sessionId: "s-2",
                toolUseId: "repl_0f3c2a9e-1",
                isEnabled: yes,
                scriptRows: (id) => id === "s-1",
            })
        ).toBe(false);
        expect(modDrawsDiffs({ config: on, harness: "claude", toolUseId: "toolu_01AbC", isEnabled: yes })).toBe(true);
    });

    it("renders a file once when the command names it through another path to the same folder", () => {
        // `/tmp` is a symlink to `/private/tmp` on macOS: git names the root by its real path and
        // the command by the typed one, and both used to render, 84 times in one day.
        const alias = join(realpathSync(tmpdir()), `gt-alias-${process.pid}`);
        symlinkSync(repo, alias);

        try {
            const current = begin({ command: `perl -pi -e 's/charlie/CHARLIE/' ${alias}/kept.ts` }, quiet);
            writeFileSync(join(repo, "kept.ts"), "alpha\nbravo\nCHARLIE\ndelta\necho\n");
            const decision = runDiffPost({ payload: current, config: { ...DEFAULT_HOOKS_CONFIG, diff: quiet } });

            expect(decision.files).toEqual([join(repo, "kept.ts")]);
            expect(stripAnsi(decision.message ?? "").match(/^Updated /gm)).toEqual(["Updated "]);
            // Labelled like Claude Code labels it: relative to the session folder.
            expect(stripAnsi(decision.message ?? "")).toStartWith("Updated kept.ts (+1 -1)");
        } finally {
            rmSync(alias);
            git(["checkout", "--", "kept.ts"]);
        }
    });
});

describe("files the harness writes during every call", () => {
    it("are never watched as named paths: the decision log, its rotation, the hooks' scratch, transcripts", () => {
        const log = defaultLogPath();

        expect(harnessOwnFile(log)).toBe(true);
        expect(harnessOwnFile(`${log}.1`)).toBe(true);
        expect(harnessOwnFile(join(claimsRoot(), "x.json"))).toBe(true);
        const claude = env.paths.getClaudeConfigDir() ?? join(homedir(), ".claude");

        expect(harnessOwnFile(join(claude, "projects", "-repo", "session.jsonl"))).toBe(true);
        expect(harnessOwnFile(join(claude, "projects", "-repo", "memory", "note.md"))).toBe(false);
        expect(harnessOwnFile(join(repo, "kept.ts"))).toBe(false);
    });
});

describe("syntax colour from highlight.js", () => {
    const palette = resolvePalette("claude-dark");

    if (!palette) {
        throw new Error("claude-dark has a palette");
    }

    it("caches a missing optional language and still loads a different language", () => {
        const loads: string[] = [];
        const registered = new Set<string>();
        const painter = {
            getLanguage: (language: string) => registered.has(language),
            registerLanguage: (language: string) => {
                registered.add(language);
            },
            highlight: () => ({ value: "painted" }),
        };
        const load = createSyntaxEngineLoader((name) => {
            loads.push(name);
            if (name.endsWith("/missing")) {
                throw new Error("fixture missing optional language");
            }
            return painter;
        });
        expect(load("missing")).toBeNull();
        expect(load("missing")).toBeNull();
        expect(load("typescript")).toBe(painter);
        expect(loads).toEqual([
            "highlight.js/lib/core",
            "highlight.js/lib/languages/missing",
            "highlight.js/lib/languages/typescript",
        ]);
    });

    it("colours a TypeScript row in Claude Code's own palette", () => {
        const rows = syntaxRows({
            text: 'const label = "a"; // note\nreturn 42;',
            path: "x.ts",
            mode: "truecolor",
        });

        expect(rows).toHaveLength(2);
        // const is a storage word, a string and a comment have their own colours.
        expect(rows?.[0]).toContain("\u001b[38;2;102;217;239mconst");
        expect(rows?.[0]).toContain('\u001b[38;2;230;219;116m"a"');
        expect(rows?.[0]).toContain("\u001b[38;2;117;113;94m// note");
        // return is a control keyword, 42 a number.
        expect(rows?.[1]).toContain("\u001b[38;2;249;38;114mreturn");
        expect(rows?.[1]).toContain("\u001b[38;2;190;132;255m42");
    });

    it("writes 256-colour codes in the 256 mode, and no truecolor code", () => {
        const rows = syntaxRows({ text: "let n = 1;", path: "x.ts", mode: "256" });

        expect(rows?.[0]).toContain("\u001b[38;5;");
        expect(rows?.[0]).not.toContain("\u001b[38;2;");
    });

    it("closes a token that spans lines at each line end and opens it again on the next", () => {
        const rows = syntaxRows({ text: "/* one\n two */\nlet a = 1;", path: "x.ts", mode: "256" });

        expect(rows).toHaveLength(3);
        expect(stripAnsi(rows?.[1] ?? "")).toBe(" two */");
        // The comment colour (117,113,94) is index 102 in the 256 palette, on both of its lines.
        expect(rows?.[0]).toContain("\u001b[38;5;102m");
        expect(rows?.[1]).toContain("\u001b[38;5;102m");
        expect(rows?.[2]).not.toContain("\u001b[38;5;102m");
    });

    it("keeps the text exactly, markup characters included", () => {
        const text = 'if (a < b && c > "d\'s") { return `x${1}`; }';
        const rows = syntaxRows({ text, path: "x.ts", mode: "256" });

        expect(stripAnsi(rows?.join("\n") ?? "")).toBe(text);
    });

    it("leaves a text to bat when none of its scopes has a colour in the palette", () => {
        expect(syntaxRows({ text: "# Title\n\n- a bullet", path: "note.md", mode: "256" })).toBeNull();
    });

    it("knows its languages by extension or name, and nothing else", () => {
        expect(languageOf("a/b.TSX")).toBe("typescript");
        expect(languageOf("Makefile")).toBe("makefile");
        expect(languageOf("notes.txt")).toBeNull();
        expect(syntaxRows({ text: "x", path: "notes.txt", mode: "256" })).toBeNull();
    });

    it("hands a file type it does not know to bat, and the whole themed block still carries colour", () => {
        const rendered = renderPatch(["@@ -1,1 +1,1 @@", "-alpha", "+beta"].join("\n"), palette);
        const block: DiffBlock = {
            head: "head",
            body: rendered.body,
            dress: themedDress({ palette, path: "notes.unknownext", width: 0 }),
        };
        const message = assembleMessage([block], { ...DEFAULT_HOOKS_CONFIG.diff, maxMessageChars: 100_000 });

        expect(DEFAULT_HOOKS_CONFIG.diff.highlighter).toBe("hljs");
        expect(stripAnsi(message)).toContain("-alpha");
        expect(stripAnsi(message)).toContain("+beta");
    });
});

describe("tools agents hooks diff log", () => {
    it("reads back what a message showed: each file, its changed lines shown, and the notes", () => {
        const message = [
            "\u001b[1mUpdated src/a.ts\u001b[0m \u001b[2m(+2 -1)\u001b[0m",
            "     4  keep",
            "     5 -old",
            "     5 +new",
            "        … 1 more lines",
            "",
            "1 file(s) changed by others in this root: b.ts",
        ].join("\n");
        const read = readMessage(message);

        expect(read.blocks).toEqual([{ verb: "Updated", path: "src/a.ts", added: 2, removed: 1, changedShown: 2 }]);
        expect(read.notes).toEqual(["1 file(s) changed by others in this root: b.ts"]);
    });

    it("marks a background task's command that the heading cuts short", () => {
        const long = `mkdir -p /x/aside && mv ~/a/auth.json /x/aside/ ; node ${"/x/".repeat(20)}login.mjs`;

        expect(deferredTaskHeading({ id: "bgA", command: "bun /x/long.ts" })).toBe(
            "background task bgA ended (bun /x/long.ts):\n"
        );
        expect(deferredTaskHeading({ id: "bgA", command: long })).toBe(
            `background task bgA ended (${long.slice(0, 79)}…):\n`
        );
        expect(deferredTaskHeading({ id: "bgA", command: "bun /x/a.ts\nbun /x/b.ts" })).toBe(
            "background task bgA ended (bun /x/a.ts…):\n"
        );
    });

    it("masks a token in both command headings before the cut, so a token cut in half cannot leak its start", () => {
        const token = `ghp_${"A1b2C3d4".repeat(5)}`;
        // The token straddles the 80-character cut: cut first, its first half no longer matches the pattern.
        const command = `cd ${"/x".repeat(29)} && GH_TOKEN=${token} gh pr view`;
        const heading = deferredTaskHeading({ id: "bgT", command });
        const lines = stripAnsi(commandLines(command, 3));

        expect(heading).not.toContain("ghp_");
        expect(lines).not.toContain("ghp_");
        expect(stripAnsi(commandLines(`TOKEN=${token} git push`, 3))).toBe("$ TOKEN=[redacted] git push");
    });

    it("splits a message at background task headings: the call's own part first, then each task's", () => {
        const message = [
            "Updated src/own.ts (+1 -0)",
            "     1 +own",
            "",
            "background task bgA ended (bun /x/long.ts):",
            "Added src/task.ts (+2 -0)",
            "     1 +one",
            "     2 +two",
        ].join("\n");
        const read = readMessage(message);

        expect(read.blocks.map((block) => block.path)).toEqual(["src/own.ts"]);
        expect(read.tasks).toEqual([
            {
                id: "bgA",
                blocks: [{ verb: "Added", path: "src/task.ts", added: 2, removed: 0, changedShown: 2 }],
                notes: [],
            },
        ]);
    });

    it("shows a command's first line and then only the lines that name a file", () => {
        const command = [
            "cd /repo && python3 - <<'PY'",
            "import json",
            "p = 'src/a.ts'",
            "print(1)",
            "PY",
            "git status",
        ].join("\n");

        expect(commandSlices({ command, files: ["/repo/src/a.ts"] })).toEqual([
            "cd /repo && python3 - <<'PY'",
            "…",
            "p = 'src/a.ts'",
            "… (6 lines)",
        ]);
    });

    it("joins the pre and post record of a call, and a pre record alone is a failed or running call", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-difflog-"));
        const log = join(dir, "hooks.jsonl");
        const now = Date.now();
        const at = (ago: number) => new Date(now - ago).toISOString();
        const rows = [
            { at: at(5000), phase: "pre", harness: "claude", session: "s1", toolUseId: "t1", captured: 3, named: 1 },
            {
                at: at(4000),
                phase: "post",
                harness: "claude",
                session: "s1",
                toolUseId: "t1",
                decision: "emitted",
                reason: "rendered",
                files: ["/r/a.ts"],
            },
            { at: at(3000), phase: "pre", harness: "claude", session: "s1", toolUseId: "t2", captured: 0, named: 0 },
            { at: at(2000), phase: "guard", harness: "claude", session: "s1", toolUseId: "t2", decision: "allow" },
        ];

        writeFileSync(log, `${rows.map((row) => SafeJSON.stringify(row)).join("\n")}\n{"torn`);

        try {
            const entries = readDiffLog({ logPath: log, since: now - 60_000 });

            expect(entries.map((entry) => [entry.toolUseId, entry.decision, entry.captured])).toEqual([
                ["t1", "emitted", 3],
                ["t2", "failed", 0],
            ]);
            expect(entries[0] ? formatEntry(entries[0], { extended: false }) : []).toContain("     -> /r/a.ts");
            expect(readDiffLog({ logPath: log, since: now - 60_000, session: "other" })).toEqual([]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("reads a command from the tail and skips an old subagent transcript", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-difflog-home-"));
        const claude = mkdtempSync(join(tmpdir(), "gt-difflog-claude-"));

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home, CLAUDE_CONFIG_DIR: claude }, () => {
                const session = "gt-bound-main";
                const project = join(claude, "projects", "proj-fixture");
                const main = join(project, `${session}.jsonl`);

                mkdirSync(join(project, session, "subagents"), { recursive: true });

                const toolLine = (id: string, command: string, timestamp: string) =>
                    SafeJSON.stringify({
                        type: "assistant",
                        timestamp,
                        message: {
                            role: "assistant",
                            content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
                        },
                    });
                const old = Array.from({ length: 800 }, (_, index) =>
                    toolLine(`toolu_old_${index}`, "echo OLD", "2020-01-01T00:00:00.000Z")
                );
                const recent = toolLine("toolu_recent", "echo RECENT-COMMAND", new Date().toISOString());

                writeFileSync(main, `${old.join("\n")}\n${recent}\n`);
                writeFileSync(
                    join(project, session, "subagents", "agent-side.jsonl"),
                    `${toolLine("toolu_side_1", "echo SIDE", new Date().toISOString())}\n`
                );

                const entry: DiffLogEntry = {
                    at: new Date().toISOString(),
                    session,
                    toolUseId: "toolu_recent",
                    harness: "claude",
                    decision: "emitted",
                    reason: "rendered",
                    files: [],
                    others: [],
                    skipped: [],
                };
                const stats = extendFromTranscripts([entry]);

                expect(stats.files).toBe(1);
                expect(stats.parsed).toBeLessThan(10);
                expect(stats.linesSeen).toBeLessThan(30);
                expect(entry.command).toContain("RECENT-COMMAND");

                const aged = "gt-bound-oldsub";
                const agedMain = join(project, `${aged}.jsonl`);

                writeFileSync(agedMain, `${toolLine("toolu_unrelated", "echo OLD", "2020-01-01T00:00:00.000Z")}\n`);

                const side = join(project, aged, "subagents", "agent-old.jsonl");

                mkdirSync(join(project, aged, "subagents"), { recursive: true });
                writeFileSync(
                    side,
                    `${toolLine("toolu_onlysub", "echo SHOULD-NOT-READ", "2026-10-15T00:00:00.000Z")}\n`
                );
                utimesSync(side, new Date("2020-01-01T00:00:00.000Z"), new Date("2020-01-01T00:00:00.000Z"));

                const hidden: DiffLogEntry = {
                    at: new Date().toISOString(),
                    session: aged,
                    toolUseId: "toolu_onlysub",
                    harness: "claude",
                    decision: "emitted",
                    reason: "rendered",
                    files: [],
                    others: [],
                    skipped: [],
                };
                const hiddenStats = extendFromTranscripts([hidden]);

                expect(hiddenStats.files).toBe(1);
                expect(hidden.command).toBeUndefined();

                // More than 8 MiB of newer turns after the call, all inside the horizon: still found.
                const long = "gt-bound-long";
                const filler = Array.from({ length: 9_000 }, (_, index) =>
                    toolLine(`toolu_filler_${index}`, `echo ${"x".repeat(1_000)}`, new Date().toISOString())
                );

                writeFileSync(
                    join(project, `${long}.jsonl`),
                    `${toolLine("toolu_early", "echo EARLY-COMMAND", new Date().toISOString())}\n${filler.join("\n")}\n`
                );

                const early: DiffLogEntry = { ...entry, session: long, toolUseId: "toolu_early" };
                const earlyStats = extendFromTranscripts([early]);

                expect(early.command).toContain("EARLY-COMMAND");
                // Each read stays one 64 KiB chunk. Growing the window made the next read 256 KiB.
                expect(earlyStats.widestRead).toBeLessThanOrEqual(64 * 1024);

                // A background task run in the main transcript and printed by a subagent's later call:
                // its blocks are in that subagent's transcript, read after the task's command is found.
                const flushedSession = "gt-bound-flushed";
                const now = new Date().toISOString();

                writeFileSync(
                    join(project, `${flushedSession}.jsonl`),
                    `${toolLine("toolu_task", "bun /x/long.ts", now)}\n`
                );
                mkdirSync(join(project, flushedSession, "subagents"), { recursive: true });

                const message = [
                    "background task bgflush ended (bun /x/long.ts):",
                    "Added src/flushed.ts (+1 -0)",
                    "     1 +flushed",
                ].join("\n");

                writeFileSync(
                    join(project, flushedSession, "subagents", "agent-flusher.jsonl"),
                    `${SafeJSON.stringify({
                        type: "attachment",
                        timestamp: now,
                        attachment: {
                            type: "hook_success",
                            hookEvent: "PostToolUse",
                            toolUseID: "toolu_flusher",
                            stdout: SafeJSON.stringify({ systemMessage: message }),
                        },
                    })}\n`
                );

                const flushed: DiffLogEntry = {
                    ...entry,
                    session: flushedSession,
                    toolUseId: "toolu_task",
                    task: "bgflush",
                    flushedBy: "toolu_flusher",
                };

                extendFromTranscripts([flushed]);

                expect(flushed.command).toContain("bun /x/long.ts");
                expect(flushed.blocks?.map((block) => block.path)).toEqual(["src/flushed.ts"]);
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
            rmSync(claude, { recursive: true, force: true });
        }
    });
});

describe("the misfires of 2026-10-14", () => {
    const plain = {
        ...DEFAULT_HOOKS_CONFIG,
        diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 },
    };

    it("names what `git stash pop` brought back in one line instead of rendering it", () => {
        writeFileSync(join(repo, "stashed.ts"), "one\n");
        git(["add", "stashed.ts"]);
        git(["commit", "-qm", "stashed"]);
        writeFileSync(join(repo, "stashed.ts"), "one\nSTASHED-EDIT\n");
        git(["stash", "-q"]);

        const current = begin({ command: "git stash pop" });

        git(["stash", "pop", "-q"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.files).toEqual([]);
        expect(decision.message ?? "").not.toContain("STASHED-EDIT");
        expect(decision.message).toContain("changed by git stash pop");
        git(["checkout", "-q", "--", "stashed.ts"]);
    });

    it("names a file moved without a change in one line, not as a Deleted and an Added block", () => {
        writeFileSync(join(repo, "mv-src.ts"), "moved\nbody\n");
        git(["add", "mv-src.ts"]);
        git(["commit", "-qm", "mv"]);
        const past = new Date(Date.now() - 60_000);
        utimesSync(join(repo, "mv-src.ts"), past, past);

        const current = begin({ command: "git mv mv-src.ts mv-dst.ts" });

        git(["mv", "mv-src.ts", "mv-dst.ts"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message ?? "").not.toContain("Deleted");
        expect(decision.message).toContain("mv-src.ts → mv-dst.ts");
        git(["commit", "-qm", "mv done"]);
    });

    it("keeps a blank context line at the end of a hunk in the full-diff note", () => {
        const path = writeFullDiff({
            toolUseId: `call-blank-${calls}`,
            command: "perl -pi -e 1 a.ts",
            parts: [{ label: "a.ts (+1 -0)", patch: "@@ -1,2 +1,3 @@\n one\n+two\n \n" }],
            notShown: [],
        });

        try {
            expect(readFileSync(path ?? "", "utf8")).toContain("@@ -1,2 +1,3 @@\n one\n+two\n \n```");
        } finally {
            rmSync(path ?? "", { force: true });
        }
    });

    it("masks a token in the command the full-diff note saves", () => {
        const token = `ghp_${"A1b2C3d4".repeat(5)}`;
        const path = writeFullDiff({
            toolUseId: `call-cmd-secret-${calls}`,
            command: `printf "${token}" > config.txt`,
            parts: [{ label: "config.txt (+1 -0)", patch: "@@ -0,0 +1 @@\n+[redacted]\n" }],
            notShown: [],
        });

        try {
            const note = readFileSync(path ?? "", "utf8");

            expect(note).toContain('printf "[redacted]" > config.txt');
            expect(note).not.toContain(token);
        } finally {
            rmSync(path ?? "", { force: true });
        }
    });

    it("names a file with uncommitted edits, moved into a new folder, in one line and not as a deletion", () => {
        writeFileSync(join(repo, "dirty-src.ts"), "committed\nbody\n");
        git(["add", "dirty-src.ts"]);
        git(["commit", "-qm", "dirty mv"]);
        writeFileSync(join(repo, "dirty-src.ts"), "committed\nbody\nUNCOMMITTED-EDIT\n");
        const past = new Date(Date.now() - 60_000);
        utimesSync(join(repo, "dirty-src.ts"), past, past);

        const current = begin({ command: "mkdir -p moved/deeper && git mv dirty-src.ts moved/deeper/dirty-dst.ts" });

        mkdirSync(join(repo, "moved", "deeper"), { recursive: true });
        git(["mv", "dirty-src.ts", "moved/deeper/dirty-dst.ts"]);

        const decision = runDiffPost({ payload: current, config: plain });

        expect(decision.message ?? "").not.toContain("Deleted");
        expect(decision.message).toContain("dirty-src.ts → moved/deeper/dirty-dst.ts");
        git(["commit", "-qam", "dirty mv done"]);
    });

    it("prints a block past maxBlockLines as its header and a count, and links the full diff", () => {
        const big = join(repo, "big.ts");
        const diff = { ...plain.diff, maxBlockLines: 5, fullDiff: "path" as const };
        const current = begin({ command: `bun /x/gen.ts ${big}` }, diff);

        writeFileSync(big, `${Array.from({ length: 12 }, (_, at) => `GENERATED-${at}`).join("\n")}\n`);

        const decision = runDiffPost({ payload: current, config: { ...plain, diff } });

        expect(decision.message).toContain("big.ts");
        expect(decision.message ?? "").not.toContain("GENERATED-3");
        expect(stripAnsi(decision.message ?? "")).toContain("… 12 more lines");
        expect(decision.message).toContain("Full diff:");
    });

    it("leaves a named file in a temp folder outside git alone while showTempScratch is off", () => {
        const scratch = realpathSync(mkdtempSync(join(tmpdir(), "gt-scratch-")));
        const note = join(scratch, "body.md");

        try {
            writeFileSync(note, "draft\n");

            const off = { ...plain, diff: { ...plain.diff, showTempScratch: false } };
            const hidden = begin({ command: `bun /x/cli.ts ${note}` }, off.diff);
            writeFileSync(note, "draft\nSCRATCH-EDIT\n");
            expect(runDiffPost({ payload: hidden, config: off }).files).not.toContain(note);

            const diff = { ...plain.diff, showTempScratch: true };
            const shown = begin({ command: `bun /x/cli.ts ${note}` }, diff);
            writeFileSync(note, "draft\nSCRATCH-AGAIN\n");
            expect(stripAnsi(runDiffPost({ payload: shown, config: { ...plain, diff } }).message ?? "")).toContain(
                "SCRATCH-AGAIN"
            );
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    it("leaves a file to another agent's call that names it and is still running", () => {
        const target = join(repo, "sibling.ts");

        writeFileSync(target, "one\n");
        git(["add", "sibling.ts"]);
        git(["commit", "-qm", "sibling"]);

        const theirs = begin({
            toolUseId: "sib-agent",
            command: `bun /x/fix.ts ${target}`,
            agentId: "agent-x",
        });
        const mine = begin({ command: "bun run codemod" });

        writeFileSync(target, "one\nSUBAGENT-EDIT\n");

        try {
            expect(runDiffPost({ payload: mine, config: plain }).files).not.toContain(target);
        } finally {
            rmSync(callDir("claude", "gt-diff-test", theirs.toolUseId ?? ""), { recursive: true, force: true });
            git(["checkout", "-q", "--", "sibling.ts"]);
        }
    });

    it("negative control: an abandoned capture of the same agent takes no file away", () => {
        const target = join(repo, "kept.ts");
        const abandoned = begin({ toolUseId: "abandoned", command: `bun /x/fix.ts ${target}` });
        const mine = begin({ command: `bun /x/other.ts ${target}` });

        writeFileSync(target, "alpha\nbravo\nSAME-AGENT\ndelta\necho\n");

        try {
            expect(runDiffPost({ payload: mine, config: plain }).message).toContain("SAME-AGENT");
        } finally {
            rmSync(callDir("claude", "gt-diff-test", abandoned.toolUseId ?? ""), { recursive: true, force: true });
            git(["checkout", "-q", "--", "kept.ts"]);
        }
    });

    it("leaves a file inside a folder the command names to the actor that recorded editing it", () => {
        const folder = join(repo, "lib-folder");
        const target = join(folder, "wizard.ts");

        mkdirSync(folder, { recursive: true });
        writeFileSync(target, "one\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "folder"]);

        const mine = begin({ command: "bun run codegen lib-folder/" });

        writeFileSync(target, "one\nOTHER-AGENT\n");
        recordTouches([
            { session: "gt-other:agent-y", start: Date.now() - 500, end: Date.now(), kind: "named", path: target },
        ]);

        try {
            expect(runDiffPost({ payload: mine, config: plain }).files).not.toContain(target);
        } finally {
            git(["checkout", "-q", "--", "lib-folder/wizard.ts"]);
        }
    });

    it("negative control: a file the command names exactly stays its own, and the log says why", () => {
        const target = join(repo, "lib-folder", "wizard.ts");
        const mine = begin({ command: `bun /x/fix.ts ${target}` });

        writeFileSync(target, "one\nMINE-EXACTLY\n");
        recordTouches([
            { session: "gt-other:agent-y", start: Date.now() - 500, end: Date.now(), kind: "named", path: target },
        ]);

        try {
            const decision = runDiffPost({ payload: mine, config: plain });

            expect(decision.files).toContain(target);
            expect(decision.attributed?.[target]).toBe("named");
        } finally {
            git(["checkout", "-q", "--", "lib-folder/wizard.ts"]);
        }
    });

    it("gives a git -C command no claim on the session folder's file of the same relative path", () => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "gt-git-c-")));
        const target = join(repo, "lib-folder", "wizard.ts");

        mkdirSync(join(other, "lib-folder"), { recursive: true });
        writeFileSync(join(other, "lib-folder", "wizard.ts"), "x\n");

        const mine = begin({ command: `git -C ${other} add lib-folder/wizard.ts` });

        writeFileSync(target, "one\nTHEIRS-IN-MAIN\n");
        recordTouches([
            { session: "gt-other:agent-y", start: Date.now() - 500, end: Date.now(), kind: "named", path: target },
        ]);

        try {
            expect(runDiffPost({ payload: mine, config: plain }).files).not.toContain(target);
        } finally {
            git(["checkout", "-q", "--", "lib-folder/wizard.ts"]);
            rmSync(other, { recursive: true, force: true });
        }
    });

    it("heads the call's own message with dim command lines, each cut to 80 characters, as diff.commandLines sets", () => {
        const target = join(repo, "command-line-probe.ts");
        const long = `sed -i s/a/b/ ${target} # ${"x".repeat(80)}`;

        try {
            const quiet = composePostDiff({ payload: begin({ command: "true" }), config: plain });

            expect(quiet.message).toBe("");

            const call = begin({ command: `${long}\nsecond line` });

            writeFileSync(target, "COMMAND-LINE\n");

            const { message } = composePostDiff({ payload: call, config: plain });
            const [first, second, third] = stripAnsi(message).split("\n");

            expect(message.slice(0, 6)).toBe("\u001b[2m$ ");
            expect(first).toBe(`$ ${long.slice(0, 79)}…`);
            expect(second).toBe("  second line");
            expect(third).toMatch(/^Added .*command-line-probe\.ts \(\+1 -0\)$/);
            expect(
                readMessage(message)
                    .blocks.map((block) => block.path)
                    .join(" ")
            ).toContain("command-line-probe.ts");

            const off = { ...plain, diff: { ...plain.diff, commandLines: 0 } };
            const again = begin({ command: long });

            writeFileSync(target, "COMMAND-LINE\nAGAIN\n");

            const bare = composePostDiff({ payload: again, config: off }).message;

            expect(stripAnsi(bare)).toMatch(/^Updated .*command-line-probe\.ts \(\+1 -0\)/);
        } finally {
            rmSync(target, { force: true });
        }

        const heredoc = "bun x.ts <<'EOF'\nbody\nEOF";

        expect(stripAnsi(commandLines(heredoc, 3))).toBe("$ bun x.ts <<'EOF'\n  body\n  EOF");
        expect(stripAnsi(commandLines(heredoc, 1))).toBe("$ bun x.ts <<'EOF'\n  … 2 more line(s)");
        expect(commandLines(heredoc, 0)).toBe("");
    });

    it("puts the call's own diff before the background tasks it prints, so diff log can split them", () => {
        const project = `gt-bg-order-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, "gt-diff-test", "tasks");
        const output = join(tasks, "bgorder1.output");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const target = join(repo, "background-order.ts");
        // Outside the task's repository, so the task cannot claim the flushing call's own file.
        const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "gt-order-")));
        const own = join(elsewhere, "own-order.ts");
        // A named file in a temp folder outside git is hidden when `showTempScratch` is off; this case needs it shown.
        const config = { ...plain, diff: { ...plain.diff, showTempScratch: true } };

        mkdirSync(tasks, { recursive: true });
        writeFileSync(output, "");
        writeFileSync(own, "seed\n");

        try {
            const started = begin({ toolUseId: "bg-order-call", command: `bun /x/long.ts ${target}` });

            runDiffPost({
                payload: {
                    ...started,
                    transcriptPath: transcript,
                    toolResponse: { backgroundTaskId: "bgorder1" },
                },
                config,
            });
            writeFileSync(target, "BACKGROUND-ORDER\n");
            writeFileSync(output, "done\n\n[exited with code 0]\n");

            const next = begin({ command: `bun /x/own.ts ${own}`, transcriptPath: transcript });

            writeFileSync(own, "seed\nOWN-ORDER\n");

            const read = readMessage(composePostDiff({ payload: next, config }).message);

            expect(read.blocks.map((block) => block.path).join(" ")).toContain("own-order.ts");
            expect(read.tasks.map((task) => task.id)).toEqual(["bgorder1"]);
            expect(read.tasks[0]?.blocks.map((block) => block.path).join(" ")).toContain("background-order.ts");
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(target, { force: true });
            rmSync(elsewhere, { recursive: true, force: true });
        }
    });

    it("defers a background call's diff to the end of its task", () => {
        const project = `gt-bg-project-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, "gt-diff-test", "tasks");
        const output = join(tasks, "bgtest1.output");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const target = join(repo, "background.ts");

        mkdirSync(tasks, { recursive: true });
        writeFileSync(output, "");

        try {
            const started = begin({ toolUseId: "bg-call", command: `bun /x/long.ts ${target}` });
            const deferred = runDiffPost({
                payload: {
                    ...started,
                    transcriptPath: transcript,
                    toolResponse: { backgroundTaskId: "bgtest1" },
                },
                config: plain,
            });

            expect(deferred.decision).toBe("deferred");

            writeFileSync(target, "BACKGROUND-EDIT\n");

            const next = begin({ command: "true", transcriptPath: transcript });
            expect(flushDeferred({ payload: next, config: plain })).toEqual([]);

            writeFileSync(output, "done\n\n[exited with code 0]\n");

            const flushed = flushDeferred({ payload: next, config: plain });

            expect(flushed.map((item) => item.task?.id)).toEqual(["bgtest1"]);
            expect(flushed[0]?.message).toContain("BACKGROUND-EDIT");
            expect(flushDeferred({ payload: next, config: plain })).toEqual([]);
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(target, { force: true });
        }
    });

    it("does not draw again an Edit made inside a background call's window; a later write by the task still draws", () => {
        const project = `gt-bg-edit-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, "gt-diff-test", "tasks");
        const output = join(tasks, "bgedit1.output");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const edited = join(repo, "edited-in-window.ts");
        const written = join(repo, "written-by-task.ts");

        mkdirSync(tasks, { recursive: true });
        writeFileSync(output, "");

        try {
            const started = begin({ toolUseId: "bg-edit-call", command: "bun /x/long.ts" });
            runDiffPost({
                payload: { ...started, transcriptPath: transcript, toolResponse: { backgroundTaskId: "bgedit1" } },
                config: plain,
            });

            // The Edit tool writes the file while the task runs; Claude Code draws that diff under the Edit.
            writeFileSync(edited, "EDIT-TOOL-CHANGE\n");
            claimFileToolState({
                payload: payload({ tool: "Edit", toolInput: { file_path: "edited-in-window.ts" } }),
                config: plain,
            });
            writeFileSync(written, "TASK-CHANGE\n");
            writeFileSync(output, "done\n\n[exited with code 0]\n");

            const flushed = flushDeferred({
                payload: begin({ command: "true", transcriptPath: transcript }),
                config: plain,
            });
            const message = flushed[0]?.message ?? "";

            expect(flushed.map((item) => item.task?.id)).toEqual(["bgedit1"]);
            expect(message).toContain("TASK-CHANGE");
            expect(message).not.toContain("EDIT-TOOL-CHANGE");
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(edited, { force: true });
            rmSync(written, { force: true });
        }
    });

    it("hands a finished background task only to a later call of the agent that started it", () => {
        const project = `gt-bg-agent-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, "gt-diff-test", "tasks");
        const output = join(tasks, "bgagent1.output");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const target = join(repo, "subagent-background.ts");

        mkdirSync(tasks, { recursive: true });
        writeFileSync(output, "");

        try {
            const started = begin({
                toolUseId: "bg-agent-call",
                command: `bun /x/long.ts ${target}`,
                agentId: "agent-sub",
            });
            const deferred = runDiffPost({
                payload: {
                    ...started,
                    transcriptPath: transcript,
                    toolResponse: { backgroundTaskId: "bgagent1" },
                },
                config: plain,
            });

            expect(deferred.decision).toBe("deferred");

            writeFileSync(target, "SUBAGENT-BACKGROUND\n");
            writeFileSync(output, "done\n\n[exited with code 0]\n");

            // The main agent shares the session: its next call must not print the subagent's task.
            const main = begin({ command: "true", transcriptPath: transcript });
            expect(flushDeferred({ payload: main, config: plain })).toEqual([]);

            const other = begin({ command: "true", transcriptPath: transcript, agentId: "agent-other" });
            expect(flushDeferred({ payload: other, config: plain })).toEqual([]);

            const own = begin({ command: "true", transcriptPath: transcript, agentId: "agent-sub" });
            const flushed = flushDeferred({ payload: own, config: plain });

            expect(flushed.map((item) => item.task?.id)).toEqual(["bgagent1"]);
            expect(flushed[0]?.message).toContain("SUBAGENT-BACKGROUND");
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(target, { force: true });
        }
    });

    it("saves a cut background diff under a note name the full-diff mod does not draw", () => {
        const project = `gt-bg-note-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, "gt-diff-test", "tasks");
        const output = join(tasks, "bgnote1.output");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const target = join(repo, "background-note.ts");

        mkdirSync(tasks, { recursive: true });
        writeFileSync(output, "");

        try {
            const started = begin({ toolUseId: "bg-note-call", command: `bun /x/long.ts ${target}` });
            runDiffPost({
                payload: {
                    ...started,
                    transcriptPath: transcript,
                    toolResponse: { backgroundTaskId: "bgnote1" },
                },
                config: plain,
            });
            writeFileSync(target, Array.from({ length: 300 }, (_, i) => `BACKGROUND-ROW-${i}`).join("\n"));
            writeFileSync(output, "done\n\n[exited with code 0]\n");

            const next = begin({ command: "true", transcriptPath: transcript });
            const note = flushDeferred({ payload: next, config: plain, maxChars: 2000 })[0]?.stats?.fullDiff ?? "";

            try {
                expect(basename(note)).toBe("bg-note-call.task.md");
            } finally {
                rmSync(note, { force: true });
            }
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(target, { force: true });
        }
    });

    it("does not announce a rename that was already gone when this command began", () => {
        writeFileSync(join(repo, "owned-src.ts"), "moved\nbody\n");
        git(["add", "owned-src.ts"]);
        git(["commit", "-qm", "owned"]);
        const past = new Date(Date.now() - 60_000);

        utimesSync(join(repo, "owned-src.ts"), past, past);

        const first = begin({ command: "git mv owned-src.ts owned-dst.ts" });

        git(["mv", "owned-src.ts", "owned-dst.ts"]);
        expect(runDiffPost({ payload: first, config: plain }).message).toContain("owned-src.ts → owned-dst.ts");

        const status = runDiffPost({ payload: begin({ command: "git status" }), config: plain }).message ?? "";

        expect(status).not.toContain("moved unchanged");
        expect(status).not.toContain("owned-src.ts → owned-dst.ts");

        const build = runDiffPost({ payload: begin({ command: "bun run build" }), config: plain }).message ?? "";

        expect(build).not.toContain("moved unchanged");
        expect(build).not.toContain("owned-src.ts → owned-dst.ts");
        git(["commit", "-qm", "owned done"]);
    });

    it("pairs one real destination only once when files and status use symlink aliases", () => {
        writeFileSync(join(repo, "alias-a.ts"), "identical alias fixture\n");
        writeFileSync(join(repo, "alias-b.ts"), "identical alias fixture\n");
        git(["add", "alias-a.ts", "alias-b.ts"]);
        git(["commit", "-qm", "alias sources"]);
        const alias = join(repo, "checkout-alias");
        symlinkSync(repo, alias, "dir");
        try {
            renameSync(join(repo, "alias-a.ts"), join(repo, "alias-new.ts"));
            rmSync(join(repo, "alias-b.ts"));
            const pairs = renamesIn({
                root: repo,
                base: "HEAD",
                files: [
                    { path: join(repo, "alias-a.ts"), root: repo, deleted: true, untracked: false },
                    { path: join(repo, "alias-b.ts"), root: repo, deleted: true, untracked: false },
                    { path: join(alias, "alias-new.ts"), root: repo, deleted: false, untracked: true },
                ],
                entries: statusEntries(repo),
            });
            expect(pairs).toHaveLength(1);
            expect(pairs[0]?.to).toBe(join(realpathSync(repo), "alias-new.ts"));
        } finally {
            rmSync(alias);
            git(["add", "alias-a.ts", "alias-b.ts", "alias-new.ts"]);
            git(["commit", "-qm", "alias move done"]);
        }
    });

    it("bounds rename directory scans before expansion and shares the remaining candidate budget", async () => {
        const dirs = ["budget-a", "budget-b", "budget-c"];
        for (const dir of dirs) {
            mkdirSync(join(repo, dir));
            writeFileSync(join(repo, dir, "one.ts"), "one\n");
            writeFileSync(join(repo, dir, "two.ts"), "two\n");
        }
        try {
            const entries = statusEntries(repo).filter((entry) => entry.path.startsWith("budget-"));
            expect(entries).toHaveLength(3);
            const gone = (count: number) =>
                Array.from({ length: count }, (_, index) => ({
                    path: join(repo, `deleted-${index}.ts`),
                    root: repo,
                    deleted: true,
                    untracked: false,
                }));
            const known = ["one.ts", "two.ts"].map((name) => ({
                path: join(repo, "budget-a", name),
                root: repo,
                deleted: false,
                untracked: true,
            }));
            const overKnown = await withSpawnCounter(async () =>
                renamesIn({
                    root: repo,
                    base: "HEAD",
                    files: [...gone(3_999), ...known],
                    entries,
                })
            );
            const overDirectories = await withSpawnCounter(async () =>
                renamesIn({
                    root: repo,
                    base: "HEAD",
                    files: gone(3_997),
                    entries,
                })
            );
            const disappeared = await withSpawnCounter(async () =>
                renamesIn({
                    root: repo,
                    base: "HEAD",
                    files: gone(3_997),
                    entries: Array.from({ length: 50 }, (_, index) => ({
                        ...entries[0],
                        path: `budget-missing-${index}/`,
                    })),
                })
            );
            expect(overKnown.result).toEqual([]);
            expect(overDirectories.result).toEqual([]);
            expect(disappeared.result).toEqual([]);
            expect([overKnown.count, overDirectories.count, disappeared.count]).toEqual([0, 2, 3]);
        } finally {
            for (const dir of dirs) {
                rmSync(join(repo, dir), { recursive: true, force: true });
            }
        }
    });

    it("pairs a whole folder moved with one mv, past the expansion cap and the old scan limit", () => {
        const names = Array.from({ length: 450 }, (_, index) => `note-${String(index).padStart(3, "0")}.md`);

        mkdirSync(join(repo, "moved-src", "inner"), { recursive: true });

        for (const [index, name] of names.entries()) {
            writeFileSync(join(repo, "moved-src", index % 2 === 0 ? name : `inner/${name}`), `body of ${name}\n`);
        }

        git(["add", "moved-src"]);
        git(["commit", "-qm", "folder to move"]);

        const past = new Date(Date.now() - 3_600_000);

        for (const dir of ["moved-src", "moved-src/inner"]) {
            for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
                if (entry.isFile()) {
                    utimesSync(join(repo, dir, entry.name), past, past);
                }
            }
        }

        const current = begin({ command: "mv moved-src moved-dst" });

        renameSync(join(repo, "moved-src"), join(repo, "moved-dst"));

        const decision = runDiffPost({ payload: current, config: plain });
        const message = decision.message ?? "";

        try {
            expect(message).toContain("450 file(s) moved unchanged");
            expect(message).toContain("moved-src/ → moved-dst/ (450 files)");
            expect(message).not.toContain("Deleted");
            expect(decision.files).toEqual([]);
        } finally {
            git(["add", "-A", "moved-src", "moved-dst"]);
            git(["commit", "-qm", "folder moved"]);
        }
    });

    it("shows a single moved file with both paths, and a renamed one too", () => {
        const text = "single\n";

        writeFileSync(join(repo, "single-a.ts"), text);
        writeFileSync(join(repo, "single-b.ts"), `${text}two\n`);
        git(["add", "single-a.ts", "single-b.ts"]);
        git(["commit", "-qm", "singles"]);
        mkdirSync(join(repo, "single-dir"), { recursive: true });

        const past = new Date(Date.now() - 3_600_000);

        utimesSync(join(repo, "single-a.ts"), past, past);
        utimesSync(join(repo, "single-b.ts"), past, past);

        const current = begin({ command: "mv single-a.ts single-dir/single-a.ts && mv single-b.ts single-c.ts" });

        renameSync(join(repo, "single-a.ts"), join(repo, "single-dir", "single-a.ts"));
        renameSync(join(repo, "single-b.ts"), join(repo, "single-c.ts"));

        const message = runDiffPost({ payload: current, config: plain }).message ?? "";

        try {
            expect(message).toContain("2 file(s) moved unchanged");
            expect(message).toContain("single-a.ts → single-dir/single-a.ts");
            expect(message).toContain("single-b.ts → single-c.ts");
        } finally {
            git(["add", "-A", "single-dir", "single-c.ts", "single-a.ts", "single-b.ts"]);
            git(["commit", "-qm", "singles moved"]);
        }
    });

    it("does not announce a rename another actor owns", () => {
        writeFileSync(join(repo, "foreign-src.ts"), "moved\nbody\n");
        git(["add", "foreign-src.ts"]);
        git(["commit", "-qm", "foreign"]);
        const past = new Date(Date.now() - 60_000);

        utimesSync(join(repo, "foreign-src.ts"), past, past);

        const current = begin({ command: "bun run build" });

        git(["mv", "foreign-src.ts", "foreign-dst.ts"]);
        recordTouches([
            {
                session: "gt-other:agent-y",
                start: Date.now() - 500,
                end: Date.now(),
                kind: "named",
                path: join(repo, "foreign-dst.ts"),
            },
        ]);

        const text = runDiffPost({ payload: current, config: plain }).message ?? "";

        expect(text).not.toContain("moved unchanged");
        expect(text).not.toContain("foreign-src.ts → foreign-dst.ts");
        git(["commit", "-qm", "foreign done"]);
    });

    it("keeps every ended background task inside one message budget", () => {
        const session = `gt-bg-budget-${process.pid}`;
        const project = `gt-bg-budget-project-${process.pid}`;
        const tasks = join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project, session, "tasks");
        const transcript = join(tmpdir(), project, "transcript.jsonl");
        const diff = { ...plain.diff, maxMessageChars: 700, highlight: "none" as const, fullDiff: "path" as const };
        const config = { ...plain, diff };
        const ids = ["bgtaskA", "bgtaskB", "bgtaskC"] as const;
        const body = (id: string) =>
            `${Array.from({ length: 80 }, (_, at) => `LINE-${id}-${at}-xxxxxxxx`).join("\n")}\n`;

        mkdirSync(tasks, { recursive: true });
        mkdirSync(join(tmpdir(), project), { recursive: true });

        try {
            const probe = join(repo, "budget-probe.ts");

            writeFileSync(probe, "seed\n");
            git(["add", "budget-probe.ts"]);
            git(["commit", "-qm", "budget probe"]);

            const probeCall = begin(
                { sessionId: session, toolUseId: "budget-probe", command: `bun /x/long.ts ${probe}` },
                diff
            );

            writeFileSync(probe, body("probe"));

            const alone = runDiffPost({ payload: probeCall, config, maxChars: Math.floor(700 / 2) });

            expect((alone.message ?? "").length).toBeGreaterThan(200);

            for (const id of ids) {
                const target = join(repo, `budget-${id}.ts`);
                const output = join(tasks, `${id}.output`);

                writeFileSync(target, "seed\n");
                git(["add", `budget-${id}.ts`]);
                git(["commit", "-qm", `budget ${id}`]);
                writeFileSync(output, "");

                const started = begin(
                    { sessionId: session, toolUseId: `call-${id}`, command: `bun /x/long.ts ${target}` },
                    diff
                );

                runDiffPost({
                    payload: {
                        ...started,
                        transcriptPath: transcript,
                        toolResponse: { backgroundTaskId: id },
                    },
                    config,
                });
                writeFileSync(target, body(id));
                writeFileSync(output, "done\n\n[exited with code 0]\n");
            }

            // A task whose message can no longer fit stays for the next post phase instead of being
            // taken and dropped, so every task is shown, over as many phases as the budget needs.
            const shown: string[] = [];

            for (let phase = 0; phase < ids.length && shown.length < ids.length; phase += 1) {
                const next = begin(
                    {
                        sessionId: session,
                        toolUseId: `budget-next-${phase}`,
                        command: "true",
                        transcriptPath: transcript,
                    },
                    diff
                );
                const composed = composePostDiff({ payload: next, config });

                expect(composed.flushed.length).toBeGreaterThan(0);
                expect(composed.message.length).toBeLessThanOrEqual(700);

                for (const item of composed.flushed) {
                    expect(item.message ?? "").not.toBe("");
                    shown.push(item.task?.id ?? "");
                }
            }

            expect(shown.sort()).toEqual([...ids].sort());
        } finally {
            rmSync(join(tmpdir(), `claude-${process.getuid?.() ?? 0}`, project), { recursive: true, force: true });
            rmSync(sessionDir("claude", session), { recursive: true, force: true });
            git([
                "checkout",
                "-q",
                "--",
                "budget-probe.ts",
                "budget-bgtaskA.ts",
                "budget-bgtaskB.ts",
                "budget-bgtaskC.ts",
            ]);
        }
    });
});

// Characterization (2026-11-05, before turnOf reads the typed turn): the key every stored change row's `turn` holds.
// 21,287 stored Claude rows carry the prompt id (`prompt_id`, the transcript's `promptId`), Codex rows its
// `turn_id`, Grok rows its `promptId`; none of this Mac's 117 Copilot sessions has a change log.
describe("turnOf: the turn key of a stored change row", () => {
    function payloadOf(raw: Record<string, unknown>): HookPayload {
        const payload = parseHookPayload(SafeJSON.stringify(raw));

        if (!payload) {
            throw new Error("the fixture payload did not parse");
        }

        return payload;
    }

    it("each harness's own turn field, then the call id, then unknown", () => {
        const claude = {
            hook_event_name: "PostToolUse",
            session_id: "c1",
            tool_use_id: "toolu_1",
            prompt_id: "p-claude",
        };
        // A real Codex payload names its model on every event and a rollout (or null) transcript.
        const codex = {
            hook_event_name: "PostToolUse",
            session_id: "x1",
            tool_use_id: "call_1",
            turn_id: "t-codex",
            model: "codex-model",
            transcript_path: null,
        };
        const grok = { hookEventName: "PostToolUse", sessionId: "g1", toolUseId: "call-1", promptId: "p-grok" };

        expect(turnOf(payloadOf(claude))).toBe("p-claude");
        expect(turnOf(payloadOf(codex))).toBe("t-codex");
        expect(turnOf(payloadOf(grok))).toBe("p-grok");
        expect(turnOf(payloadOf({ hook_event_name: "PostToolUse", session_id: "c1", tool_use_id: "toolu_2" }))).toBe(
            "toolu_2"
        );
        expect(turnOf(payloadOf({ hook_event_name: "PostToolUse", session_id: "c1", prompt_id: "" }))).toBe("unknown");
    });

    it("changed on purpose: a Copilot payload's turn stays in raw, so its row is keyed by its call", () => {
        const copilot = { hookEventName: "postToolUse", sessionId: "p1", toolUseId: "call-p1", turnId: "t-copilot" };
        expect(turnOf(payloadOf(copilot))).toBe("call-p1");
    });
});

/**
 * The rule order of `attribute` (2026-11-12). Each case is one variant from two days of real decisions joined with
 * the transcripts: the false blocks first, then the true ones that must stay.
 */
describe("the rule that decides whose a changed file is", () => {
    const root = "/checkout";
    const file = "/checkout/src/dev-monitor.ts";
    const since = Date.parse("2026-11-12T01:00:00Z");
    const minutes = (count: number) => count * 60_000;
    const context = (over: Partial<AttributionContext> = {}): AttributionContext => ({
        session: "mine",
        since,
        now: since + 40_000,
        named: mentionsFrom([]),
        mentions: () => mentionsFrom([]),
        readOnly: () => false,
        others: () => new Map(),
        ownCalls: () => new Set(),
        busyRoots: () => new Set(),
        siblings: () => new Set(),
        writes: () => ({ mine: new Map(), theirs: new Map() }),
        scripts: () => [],
        ownRoot: () => false,
        workFolders: () => null,
        contested: () => false,
        ...over,
    });
    const plain = { ...DEFAULT_HOOKS_CONFIG, diff: { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const } };
    const theirs = (at: number) => new Map([[file, { session: "theirs", at }]]);
    const rule = (over: Partial<AttributionContext> = {}) => attribute({ file, root, context: context(over) });

    it("a command that only runs a program proves nothing in a root other sessions work in", () => {
        // `timeout 40 docker system df` was shown a patch another session's agent wrote into the same folder.
        expect(rule()).toEqual({ kind: "ambiguous", rule: "unproven" });
    });

    it("an old mention does not make another session's fresh write this call's", () => {
        // `swift test --filter …` was shown a file this session had once read and another session was editing.
        const over = {
            mentions: () => mentionsFrom([file]),
            writes: () => ({ mine: new Map(), theirs: theirs(since - minutes(20)) }),
        };

        expect(rule(over)).toEqual({ kind: "others", rule: "foreign-owned" });
        // Also when this session's own proof has a time, and that time is before their write.
        expect(
            rule({
                writes: () => ({ mine: new Map([[file, since - minutes(50)]]), theirs: theirs(since - minutes(20)) }),
            })
        ).toEqual({ kind: "others", rule: "foreign-owned" });
    });

    it("a file read ten minutes ago and changed by a script now is this session's, also after another session's write", () => {
        const read = new Map([[file, since - minutes(10)]]);

        expect(rule({ writes: () => ({ mine: read, theirs: new Map() }) })).toEqual({
            kind: "mentioned",
            rule: "own-file",
        });
        expect(rule({ writes: () => ({ mine: read, theirs: theirs(since - minutes(30)) }) })).toEqual({
            kind: "mentioned",
            rule: "own-file",
        });
        // An exact path an earlier command named has no time: it counts while no other session wrote the file.
        expect(rule({ mentions: () => mentionsFrom([file]) })).toEqual({ kind: "mentioned", rule: "own-file" });
    });

    it("another session's write inside the call's window beats a folder the command names, never the file itself", () => {
        const inWindow = { writes: () => ({ mine: new Map(), theirs: theirs(since + 5_000) }) };

        expect(rule({ ...inWindow, named: mentionsFrom(["/checkout/src"]) })).toEqual({
            kind: "others",
            rule: "other-wrote",
        });
        expect(rule({ named: mentionsFrom(["/checkout/src"]) })).toEqual({ kind: "named", rule: "named-folder" });
        expect(rule({ ...inWindow, named: mentionsFrom([file]) })).toEqual({ kind: "named", rule: "named" });
    });

    it("a long call does not collect what another session wrote while it ran", () => {
        // A 90-minute gate script: this session read the file before the call, another session wrote it during it.
        const long = {
            since: since - minutes(90),
            writes: () => ({ mine: new Map([[file, since - minutes(100)]]), theirs: theirs(since - minutes(30)) }),
        };

        expect(rule(long)).toEqual({ kind: "others", rule: "other-wrote" });
    });

    it("a script the command runs is proof when it spells the file's path, not for a common bare name", () => {
        const scripts = (text: string) => () => [{ path: "/checkout/scripts/gen.ts", text }];

        expect(rule({ scripts: scripts('write("src/dev-monitor.ts", out)') })).toEqual({
            kind: "named",
            rule: "scripted",
        });
        expect(rule({ scripts: scripts('write("dev-monitor.ts", out)') })).toEqual({ kind: "named", rule: "scripted" });
        expect(scriptNames({ scripts: scripts('open("index.ts")')(), file: "/checkout/index.ts", root })).toBe(false);
        // The script is not proof of its own change.
        expect(scriptNames({ scripts: [{ path: file, text: file }], file, root })).toBe(false);
    });

    it("a script spells the file only as a whole path or name, never inside a longer one", () => {
        const scripts = (text: string) => [{ path: "/checkout/scripts/gen.ts", text }];

        expect(scriptNames({ scripts: scripts('write("src/dev-monitor.ts.bak", out)'), file, root })).toBe(false);
        expect(scriptNames({ scripts: scripts('write("my-dev-monitor.ts", out)'), file, root })).toBe(false);
        // NEGATIVE CONTROL: the name at the end of another path still names the file.
        expect(scriptNames({ scripts: scripts('write("../src/dev-monitor.ts", out)'), file, root })).toBe(true);
    });

    it("only a script the command executes is read for proof, never one it copies or prints", () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "gt-scripted-")));
        const script = join(dir, "scripts", "catalog.ts");
        // A path below a cloud storage folder: reading it could download it, so it is never read for proof.
        const cloud = join(dir, "Library", "CloudStorage", "Drive", "scripts", "catalog.ts");

        try {
            for (const path of [script, cloud]) {
                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, 'write("src/dev-monitor.ts", out)');
            }

            expect(executedScripts("cp scripts/catalog.ts /tmp/catalog-copy.ts && cat scripts/catalog.ts")).toEqual([]);
            expect(scriptTexts({ paths: [script], command: "cp scripts/catalog.ts /tmp/catalog-copy.ts" })).toEqual([]);
            expect(executedScripts("cd x && bun run scripts/catalog.ts --check | tee out")).toEqual([
                "scripts/catalog.ts",
            ]);
            expect(scriptTexts({ paths: [script], command: "bun scripts/catalog.ts" }).map((s) => s.path)).toEqual([
                script,
            ]);
            expect(scriptTexts({ paths: [cloud], command: "bun scripts/catalog.ts" })).toEqual([]);
            expect(executedScripts("./scripts/gen.sh a && python3 -u tools/make.py")).toEqual([
                "./scripts/gen.sh",
                "tools/make.py",
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("a runner's unnamed change is shown in a root that is this session's alone, never a file another actor took", () => {
        expect(rule({ ownRoot: () => true })).toEqual({ kind: "runner", rule: "own-root" });
        expect(
            rule({
                ownRoot: () => true,
                others: () =>
                    new Map([
                        [
                            file,
                            [{ session: "theirs", start: since, end: since + 1, kind: "runner" as const, path: file }],
                        ],
                    ]),
            })
        ).toEqual({ kind: "ambiguous", rule: "unproven" });
    });

    it("a runner's unnamed change outside every folder the command works in is nobody's to prove", () => {
        // 2026-12-16: a background `composer install` in one project of a repository ran for 8 minutes and was shown
        // 15 files a Codex thread edited in a sibling project meanwhile. Codex edits leave no change-log row, so the
        // root looked like this session's alone.
        const own = (folders: string[] | null) => rule({ ownRoot: () => true, workFolders: () => folders });

        expect(own(["/checkout/other"])).toEqual({ kind: "ambiguous", rule: "unproven" });
        // A folder whose name only starts the same is not that folder.
        expect(own(["/checkout/sr"])).toEqual({ kind: "ambiguous", rule: "unproven" });
        // NEGATIVE CONTROLS: the folder that holds the file, the root itself, and a row whose folders are not known.
        expect(own(["/checkout/other", "/checkout/src"])).toEqual({ kind: "runner", rule: "own-root" });
        expect(own([root])).toEqual({ kind: "runner", rule: "own-root" });
        expect(own(null)).toEqual({ kind: "runner", rule: "own-root" });
        // A folder the command names counts as one it works in (`git -C /checkout merge …` from another cwd).
        expect(rule({ ownRoot: () => true, workFolders: () => ["/elsewhere"], named: mentionsFrom([root]) })).toEqual({
            kind: "runner",
            rule: "own-root",
        });
        // A root under this session's own folder is its own wherever the command runs.
        const worktree = "/tmp/cc/project/mine/worktrees/a";
        const inWorktree = attribute({
            file: `${worktree}/src/a.ts`,
            root: worktree,
            context: context({ ownRoot: () => true, workFolders: () => ["/elsewhere"] }),
        });
        expect(inWorktree).toEqual({ kind: "runner", rule: "own-root" });
    });

    it("an agent the hook cannot see in the call's roots contests every rule that only infers ownership", () => {
        // 2026-12-16: three days of decisions judged call by call: 75 of 82 files another agent wrote and these rules
        // showed in the wrong session came while a Codex thread worked in the same repository (apply_patch, its own
        // formatter, genesis_replace), and none of the 449 files judged the call's own did.
        const contested = { contested: () => true };
        const folder = mentionsFrom([`${root}/src`]);

        expect(rule({ ...contested, ownRoot: () => true })).toEqual({ kind: "ambiguous", rule: "contested" });
        expect(rule({ ...contested, mentions: () => mentionsFrom([file]) })).toEqual({
            kind: "ambiguous",
            rule: "contested",
        });
        expect(rule({ ...contested, named: folder })).toEqual({ kind: "ambiguous", rule: "contested" });
        // NEGATIVE CONTROLS: a file the command names, a root under this session's own folder, an uncontested call.
        expect(rule({ ...contested, named: mentionsFrom([file]) })).toEqual({ kind: "named", rule: "named" });
        const worktree = "/tmp/cc/project/mine/worktrees/a";
        const own = attribute({
            file: `${worktree}/src/a.ts`,
            root: worktree,
            context: context({ ...contested, ownRoot: () => true }),
        });
        expect(own).toEqual({ kind: "runner", rule: "own-root" });
        expect(rule({ named: folder })).toEqual({ kind: "named", rule: "named-folder" });
        // A contested file is no other writer's: the summary lists it with the files nobody can prove.
        const items = [
            { path: "a", rule: "foreign-owned" },
            { path: "b", rule: "contested" },
            { path: "c", rule: "unproven" },
        ];
        expect(splitOthers(items)).toEqual({ byOthers: [items[0]], unproven: [items[1], items[2]] });
        // Per root: the file's root is the one asked about, and a writer only in another root of the call contests
        // nothing here.
        const asked: string[] = [];
        const elsewhere = (at: string) => {
            asked.push(at);
            return at !== root;
        };
        expect(rule({ contested: elsewhere, ownRoot: () => true })).toEqual({ kind: "runner", rule: "own-root" });
        expect(asked).toEqual([root]);
    });

    it("an unseen writer works in a root, is not this session, and ran no call this hook saw", () => {
        const at = since;
        const active = [
            { sessionId: "mine", cwd: root, at },
            { sessionId: "mine:agent-1", cwd: `${root}/src`, at },
            { sessionId: "hooked", cwd: root, at },
            { sessionId: "elsewhere", cwd: "/other-repo", at },
            { sessionId: "prefix", cwd: "/checkout-two", at },
            { sessionId: "home", cwd: "/", at },
        ];
        const seen = new Set(["hooked"]);

        expect(unseenWriterIn({ roots: [root], session: "mine", active, seen })).toBeNull();
        const codex = { sessionId: "codex", cwd: `${root}/src`, at };
        expect(unseenWriterIn({ roots: [root], session: "mine", active: [...active, codex], seen })).toEqual(codex);
        // A thread in a linked worktree of the root's repository writes into the main checkout too (its plans):
        // 2026-12-16, a Codex thread in a T3 worktree of GenesisPlayground wrote the main checkout's plan file.
        const linked = { sessionId: "linked", cwd: "/t3/worktrees/repo/t3-x/src", at };
        const dirsOf = (path: string) =>
            path.startsWith("/t3/worktrees/repo/t3-x")
                ? {
                      root: "/t3/worktrees/repo/t3-x",
                      gitDir: `${root}/.git/worktrees/t3-x`,
                      commonDir: `${root}/.git`,
                      linked: true,
                  }
                : { root: path, gitDir: `${path}/.git`, commonDir: `${path}/.git`, linked: false };
        expect(unseenWriterIn({ roots: [root], session: "mine", active: [linked], seen, dirsOf })).toEqual(linked);
        expect(unseenWriterIn({ roots: ["/other"], session: "mine", active: [linked], seen, dirsOf })).toBeNull();
    });

    it("one snapshot of the sessions at work serves the calls of the next two seconds", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-active-snapshot-")), "active-sessions.json");
        let reads = 0;
        const read = (from: number) => {
            reads++;
            return [{ sessionId: "codex", cwd: root, at: from + 60_000 }];
        };
        const now = since + 120_000;

        expect(activeSessionsSince({ since, read, now, path }).map((s) => s.sessionId)).toEqual(["codex"]);
        expect(activeSessionsSince({ since: since + 1_000, read, now: now + 1_000, path })).toHaveLength(1);
        expect(reads).toBe(1);
        // NEGATIVE CONTROLS: an expired snapshot, and a call that began before the snapshot reaches.
        activeSessionsSince({ since, read, now: now + SNAPSHOT_TTL_MS, path });
        expect(reads).toBe(2);
        activeSessionsSince({ since: since - 600_000, read, now: now + SNAPSHOT_TTL_MS + 1, path });
        expect(reads).toBe(3);
    });

    it("the main checkout of a path, through a linked worktree's .git file", () => {
        const base = mkdtempSync(join(tmpdir(), "gt-main-checkout-"));
        const main = join(base, "repo");
        const linked = join(base, "wt");
        mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
        mkdirSync(join(linked, "src"), { recursive: true });
        writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);

        expect(mainCheckoutOf(join(linked, "src"))).toBe(main);
        expect(mainCheckoutOf(main)).toBe(main);
        expect(mainCheckoutOf(base)).toBeNull();
    });

    it("a linked worktree of a repository whose git folder is kept apart counts as a writer in its main checkout", () => {
        // `git init --separate-git-dir /meta/project`: the worktree's metadata sits under /meta/project/worktrees, not
        // under a `.git` folder, so only the shared git folder ties the two checkouts together.
        const base = mkdtempSync(join(tmpdir(), "gt-separate-git-"));
        const meta = join(base, "meta", "project");
        const main = join(base, "main");
        const linked = join(base, "topic");
        mkdirSync(join(meta, "worktrees", "topic"), { recursive: true });
        writeFileSync(join(meta, "worktrees", "topic", "commondir"), "../..\n");
        mkdirSync(main, { recursive: true });
        mkdirSync(join(linked, "src"), { recursive: true });
        writeFileSync(join(main, ".git"), `gitdir: ${meta}\n`);
        writeFileSync(join(linked, ".git"), `gitdir: ${join(meta, "worktrees", "topic")}\n`);

        expect(gitDirsOf(join(linked, "src"))).toEqual({
            root: linked,
            gitDir: join(meta, "worktrees", "topic"),
            commonDir: meta,
            linked: true,
        });
        expect(gitDirsOf(main)).toEqual({ root: main, gitDir: meta, commonDir: meta, linked: false });
        const writer = { sessionId: "codex", cwd: join(linked, "src"), at: since };
        expect(unseenWriterIn({ roots: [main], session: "mine", active: [writer], seen: new Set() })).toEqual(writer);
        // NEGATIVE CONTROL: another main checkout does not share the folder.
        const other = join(base, "other");
        mkdirSync(join(other, ".git"), { recursive: true });
        expect(unseenWriterIn({ roots: [other], session: "mine", active: [writer], seen: new Set() })).toBeNull();
    });

    it("a file another call or a file tool of this session named while this call ran is that call's", () => {
        // 2026-12-16: a background `bun` run of this session was shown two test files that its own code-mode script
        // edited 2 seconds before the task ended; the file tool had recorded both as named touches of the session.
        expect(rule({ ownCalls: () => new Set([file]), mentions: () => mentionsFrom([file]) })).toEqual({
            kind: "others",
            rule: "other-call",
        });
        // NEGATIVE CONTROL: the command names the file itself.
        expect(rule({ ownCalls: () => new Set([file]), named: mentionsFrom([file]) })).toEqual({
            kind: "named",
            rule: "named",
        });
    });

    it("the session's own named touches since the call began count, and no one else's", () => {
        const ledger = join(mkdtempSync(join(tmpdir(), "gt-own-touches-")), "touches.log");
        recordTouches(
            [
                { session: "mine", start: since + 1_000, end: since + 1_000, kind: "named", path: file },
                { session: "mine", start: since - 9_000, end: since - 9_000, kind: "named", path: "/checkout/old.ts" },
                {
                    session: "mine",
                    start: since + 2_000,
                    end: since + 2_000,
                    kind: "mentioned",
                    path: "/checkout/read.ts",
                },
                {
                    session: "theirs",
                    start: since + 1_000,
                    end: since + 1_000,
                    kind: "named",
                    path: "/checkout/theirs.ts",
                },
            ],
            ledger
        );

        expect([...ownNamedSince({ actor: "mine", since, path: ledger })]).toEqual([file]);
    });

    it("a command that cannot write and a file another call named stay first", () => {
        expect(rule({ readOnly: () => true, named: mentionsFrom([file]) })).toEqual({
            kind: "others",
            rule: "read-only",
        });
        expect(rule({ siblings: () => new Set([file]), mentions: () => mentionsFrom([file]) })).toEqual({
            kind: "others",
            rule: "other-named",
        });
    });

    it("a root is the session's own by its id in the path, or when no other session shows work in it", () => {
        const base = {
            root,
            session: "mine",
            since,
            busy: new Set<string>(),
            touched: [] as string[],
            writes: { mine: new Map(), theirs: new Map() },
            active: [] as Array<{ session: string; roots: string[] }>,
        };

        expect(rootIsOwn(base)).toBe(true);
        expect(rootIsOwn({ ...base, active: [{ session: "theirs", roots: ["/elsewhere"] }] })).toBe(true);
        expect(rootIsOwn({ ...base, active: [{ session: "mine", roots: [root] }] })).toBe(true);
        expect(rootIsOwn({ ...base, active: [{ session: "theirs", roots: [root] }] })).toBe(false);
        expect(rootIsOwn({ ...base, busy: new Set([root]) })).toBe(false);
        expect(rootIsOwn({ ...base, touched: ["/checkout/b.ts"] })).toBe(false);
        expect(rootIsOwn({ ...base, touched: ["/checkout-two/b.ts"] })).toBe(true);
        expect(rootIsOwn({ ...base, writes: { mine: new Map(), theirs: theirs(since - minutes(5)) } })).toBe(false);
        // A worktree under the session's own folder, even with another session's command running in it.
        expect(
            rootIsOwn({
                ...base,
                root: "/tmp/cc/project/mine/worktrees/a",
                busy: new Set(["/tmp/cc/project/mine/worktrees/a"]),
            })
        ).toBe(true);
    });

    it("reads who wrote what from the change logs: own writes at any age, another session's within the hour", () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "gt-attr-logs-")));
        const row = (session: string, path: string, at: number) =>
            SafeJSON.stringify({
                ts: new Date(at).toISOString(),
                provider: "claude",
                session,
                turn: "t1",
                tool: "Edit",
                cwd: root,
                path,
                beforeOid: null,
                afterOid: null,
                source: "edit",
            });
        const write = (session: string, lines: string[]) => {
            mkdirSync(join(dir, session), { recursive: true });
            writeFileSync(changeLogPathIn(dir, session), `${lines.join("\n")}\n`);
        };

        write("gt-attr-writes-mine", [row("gt-attr-writes-mine", "/checkout/old.ts", since - minutes(60 * 30))]);
        write("gt-attr-writes-theirs", [
            row("gt-attr-writes-theirs", "/checkout/fresh.ts", since - minutes(20)),
            row("gt-attr-writes-theirs", "/checkout/fresh.ts", since - minutes(10)),
            row("gt-attr-writes-theirs", "/checkout/stale.ts", since - minutes(61)),
        ]);
        // This session's log was last written long ago: it is still read, because its own write counts at any age.
        const old = new Date(since - minutes(60 * 30));
        utimesSync(changeLogPathIn(dir, "gt-attr-writes-mine"), old, old);
        utimesSync(changeLogPathIn(dir, "gt-attr-writes-theirs"), new Date(since), new Date(since));

        const writes = sessionWrites({ session: "gt-attr-writes-mine", since, dir });

        expect(writes.mine.get("/checkout/old.ts")).toBe(since - minutes(60 * 30));
        expect(writes.theirs.get("/checkout/fresh.ts")).toEqual({
            session: "gt-attr-writes-theirs",
            at: since - minutes(10),
        });
        expect(writes.theirs.has("/checkout/stale.ts")).toBe(false);
        expect(writes.theirs.has("/checkout/old.ts")).toBe(false);

        rmSync(dir, { recursive: true, force: true });
    });

    it("keeps a time only for a file tool's exact path, and lists the sessions that began a call in the window", () => {
        const at = since - minutes(10);
        const times = fileTimesOf([
            { tool: "Read", input: { file_path: file }, cwd: root, at },
            { tool: "Read", input: { file_path: file }, cwd: root, at: at - 5_000 },
            { tool: "Bash", input: { command: `cat ${file.replace("dev-monitor", "by-command")}` }, cwd: root, at },
            { tool: "Grep", input: { path: "/checkout/src", pattern: "x" }, cwd: root, at },
            { tool: "Edit", input: { file_path: "/checkout/src/no-time.ts" }, cwd: root },
        ]);

        expect([...times]).toEqual([[file, at]]);

        const states = realpathSync(mkdtempSync(join(tmpdir(), "gt-attr-states-")));
        const state = (name: string, roots: string[], modified: number) => {
            writeFileSync(join(states, `${name}.json`), SafeJSON.stringify({ lastPre: modified, roots }));
            utimesSync(join(states, `${name}.json`), new Date(modified), new Date(modified));
        };

        state("recent", [root], since - minutes(5));
        state("long-ago", [root], since - minutes(90));
        writeFileSync(join(states, "recent.files.tsv"), "1\t/x\n");

        expect(activeSessions({ since: since - minutes(60), root: states })).toEqual([
            { session: "recent", roots: [root] },
        ]);

        rmSync(states, { recursive: true, force: true });
    });

    it("end to end: the log row names the rule for a printed file and for a declined one", () => {
        const logs = realpathSync(mkdtempSync(join(tmpdir(), "gt-attr-e2e-")));
        const named = join(repo, "rule-named.ts");
        const foreign = join(repo, "rule-foreign.ts");

        writeFileSync(named, "one\n");
        writeFileSync(foreign, "one\n");
        git(["add", "-A"]);
        git(["commit", "-qm", "rule fixtures"]);

        const current = begin({ sessionId: "gt-attr-e2e", command: "bun scripts/build.ts rule-named.ts" });

        writeFileSync(named, "one\nNAMED-BY-THE-COMMAND\n");
        writeFileSync(foreign, "one\nANOTHER-SESSION-WROTE-THIS\n");
        mkdirSync(join(logs, "gt-attr-e2e-other"), { recursive: true });
        writeFileSync(
            changeLogPathIn(logs, "gt-attr-e2e-other"),
            `${SafeJSON.stringify({
                ts: new Date(Date.now() + 1_000).toISOString(),
                provider: "claude",
                session: "gt-attr-e2e-other",
                turn: "t1",
                tool: "Write",
                cwd: repo,
                path: foreign,
                beforeOid: null,
                afterOid: null,
                source: "write",
            })}\n`
        );

        const decision = runDiffPost({ payload: current, config: plain, changeLogs: logs, record: () => {} });

        expect(decision.attributed).toEqual({ [named]: "named" });
        expect(decision.declined).toEqual({ [foreign]: "other-wrote" });
        expect(decision.message).toContain("NAMED-BY-THE-COMMAND");
        expect(decision.message).not.toContain("ANOTHER-SESSION-WROTE-THIS");
        expect(decision.message).toContain("1 file(s) changed by others in this root: rule-foreign.ts");

        git(["checkout", "-q", "--", "."]);
        rmSync(logs, { recursive: true, force: true });
    });

    it("the audit replays logged calls: an unproven runner block drops, a named file and an own root stay", () => {
        const at = (offset: number) => new Date(since + offset).toISOString();
        const entry = (over: Partial<DiffLogEntry>): DiffLogEntry => ({
            at: at(40_000),
            began: at(0),
            session: "mine",
            toolUseId: "call-1",
            harness: "claude",
            decision: "emitted",
            reason: "rendered a diff the harness did not",
            files: [],
            others: [],
            skipped: [],
            roots: [root],
            ...over,
        });
        const folder = "/checkout/src/gen/out.ts";
        const own = "/tmp/cc/project/mine/worktrees/a/b.ts";
        const rows = auditDiffLog({
            entries: [
                // Another session began a call in the same root twenty minutes before: the root is shared.
                entry({
                    session: "theirs",
                    toolUseId: "call-0",
                    at: at(-minutes(20) + 5_000),
                    began: at(-minutes(20)),
                }),
                entry({
                    files: [file, "/checkout/named.ts", folder, own],
                    roots: [root, "/tmp/cc/project/mine/worktrees/a"],
                    attributed: {
                        [file]: "runner",
                        "/checkout/named.ts": "named",
                        [folder]: "named folder",
                        [own]: "runner",
                    },
                }),
            ],
            // Another session's Write of the folder-named file, inside the window.
            writes: fileToolWrites([
                {
                    ts: at(10_000),
                    provider: "claude",
                    session: "theirs",
                    turn: "t",
                    tool: "Write",
                    cwd: root,
                    path: folder,
                    beforeOid: null,
                    afterOid: null,
                    source: "write",
                },
            ]),
            mentionsFor: () => mentionsFrom([]),
        });

        expect(rows.map((row) => [row.file, row.logged, row.replayed, row.ours])).toEqual([
            [file, "own-root", "unproven", false],
            ["/checkout/named.ts", "named", "named", true],
            [folder, "named-folder", "other-wrote", false],
            [own, "own-root", "own-root", true],
        ]);
        expect(rows[2]?.foreign).toEqual({ session: "theirs", at: at(10_000) });
        expect(summarizeAudit(rows)).toMatchObject({ printed: 4, dropped: 2, declined: 0, recovered: 0 });
    });

    it("another session's failed call in the root, read back from the log, makes the root shared in the audit", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-audit-log-"));
        const log = join(dir, "hooks.jsonl");
        const at = (offset: number) => new Date(since + offset).toISOString();
        const records = [
            // Their call began in the same root and never got a post record (it failed, or still runs).
            {
                at: at(-minutes(20)),
                phase: "pre",
                harness: "claude",
                session: "theirs",
                toolUseId: "t0",
                roots: [root],
            },
            { at: at(0), phase: "pre", harness: "claude", session: "mine", toolUseId: "t1", roots: [root] },
            {
                at: at(40_000),
                phase: "post",
                harness: "claude",
                session: "mine",
                toolUseId: "t1",
                decision: "emitted",
                reason: "rendered",
                files: [file],
                attributed: { [file]: "runner" },
            },
        ];

        writeFileSync(log, `${records.map((record) => SafeJSON.stringify(record)).join("\n")}\n`);

        try {
            const rows = auditDiffLog({
                entries: readDiffLog({ logPath: log, since: since - minutes(30) }),
                writes: new Map(),
                mentionsFor: () => mentionsFrom([]),
            });

            expect(rows.map((row) => [row.file, row.replayed])).toEqual([[file, "unproven"]]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("the audit horizon cuts the rows, never the evidence: a call just before it still makes a root shared", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-audit-horizon-"));
        const log = join(dir, "hooks.jsonl");
        const at = (offset: number) => new Date(since + offset).toISOString();
        const call = (session: string, id: string, offset: number, files: string[]) => [
            { at: at(offset), phase: "pre", harness: "claude", session, toolUseId: id, roots: [root] },
            {
                at: at(offset + 5_000),
                phase: "post",
                harness: "claude",
                session,
                toolUseId: id,
                decision: "emitted",
                reason: "rendered",
                files,
                attributed: Object.fromEntries(files.map((path) => [path, "runner"])),
            },
        ];
        const records = [...call("theirs", "t0", -minutes(10), []), ...call("mine", "t1", 1_000, [file])];

        writeFileSync(log, `${records.map((record) => SafeJSON.stringify(record)).join("\n")}\n`);

        try {
            // Read from the horizon alone, their call is gone and the root looks like this session's.
            const blind = auditDiffLog({
                entries: readDiffLog({ logPath: log, since }),
                writes: new Map(),
                mentionsFor: () => mentionsFrom([]),
            });
            expect(blind.map((row) => row.replayed)).toEqual(["own-root"]);

            const rows = auditHorizon({ logPath: log, since, changeLogs: dir });
            expect(rows.map((row) => [row.session, row.file, row.replayed])).toEqual([["mine", file, "unproven"]]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
