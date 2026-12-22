import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
    appendFileSync,
    closeSync,
    fsyncSync,
    mkdtempSync,
    openSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { join } from "node:path";
import { withSpawnCounter } from "@app/benchmark/lib";
import { fakeDriver } from "@genesiscz/utils/fs/watch-driver/fake";
import { startGenesisToolsService } from "@genesiscz/utils/genesis-tools/service/host";
import { createWorktreeService } from "@genesiscz/utils/genesis-tools/worktree/service";
import { readNarrowStatus } from "@genesiscz/utils/git/narrow-status";
import type { StatusEntry } from "@genesiscz/utils/git/porcelain";
import { TestRepo } from "@genesiscz/utils/git/test-repo";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MetricsRecorder } from "@genesiscz/utils/metrics";
import type { MetricEventRow } from "@genesiscz/utils/metrics/types";
import { DEFAULT_HOOKS_CONFIG, HOOK_CONFIG_SECTIONS } from "../../config";
import { statusOf } from "../../git";
import { callDir } from "../../paths";
import { applySetting } from "../../set-config";
import { buildStatusReport, gateRows, reportFromEvents } from "./gates";
import { gitMode } from "./git";
import { armsFor, STATUS_MODES } from "./modes";
import { narrowGitMode } from "./narrow-git";
import { gitReads, prepareStatus, rotated, statusEligible } from "./prepare";
import { compareToReference, PARITY_CLASSES } from "./shadow";
import { snapshotArm } from "./snapshot";
import { type StatusArm, unbuiltArm } from "./types";

/** A fake shadow arm that drops the first entry of the Git view. */
const dropFirst: StatusArm = {
    id: "drop-first",
    mode: "narrow-git",
    async observe(request) {
        const summary = statusOf(request.root);
        return {
            state: "ok",
            view: { head: summary.branch?.oid ?? null, entries: summary.entries.slice(1) },
            mark: null,
            source: "fake",
            cost: { cpuMs: 1, wallMs: 1, gitSpawns: 1, serviceCpuMs: null, fullStatus: true },
        };
    },
};

interface Recorded {
    metric: string;
    value: number;
    dims: Record<string, unknown>;
}

function memoryRecorder(): MetricsRecorder & { events: Recorded[] } {
    const events: Recorded[] = [];
    return {
        events,
        record: (_project, metric, value, dims) => {
            events.push({ metric, value, dims: dims ?? {} });
        },
        flush: () => {},
    };
}

function statusConfig(patch: (config: typeof DEFAULT_HOOKS_CONFIG.diff.status) => void) {
    const config = structuredClone(DEFAULT_HOOKS_CONFIG.diff.status);
    patch(config);
    return config;
}

const call = {
    harness: "claude" as const,
    sessionId: `status-test-${process.pid}`,
    toolUseId: "toolu_status_1",
    command: "echo hi > out.txt",
    dir: null,
};

describe("diff.status config", () => {
    it("an absent key loads the defaults, a partial one merges field by field, a wrong id is a problem", () => {
        expect(DEFAULT_HOOKS_CONFIG.diff.status).toEqual({
            active: { read: "git", write: "git" },
            shadow: { modes: [], every: 1, budgetMs: 400 },
            modes: {
                git: {},
                snapshot: {
                    driver: "watchman",
                    shadowDrivers: [],
                    deadlineMs: 700,
                    fenceMs: 500,
                    releaseIdleMinutes: 360,
                },
                "narrow-git": {},
            },
        });
        const problems: string[] = [];
        const merged = HOOK_CONFIG_SECTIONS.diff.merge(
            { status: { active: { read: "narrow-git", write: "fsmonitor" }, modes: { snapshot: { fenceMs: 250 } } } },
            problems
        );
        expect(merged.status.active).toEqual({ read: "narrow-git", write: "git" });
        expect(merged.status.modes.snapshot).toEqual({
            driver: "watchman",
            shadowDrivers: [],
            deadlineMs: 700,
            fenceMs: 250,
            releaseIdleMinutes: 360,
        });
        expect(problems).toEqual(['diff.status.active.write: unknown id "fsmonitor", using git']);
    });

    it("set takes the nested keys and comma lists, and refuses an unknown id", () => {
        let config = applySetting(DEFAULT_HOOKS_CONFIG, "diff.status.shadow.modes", "snapshot,narrow-git");
        config = applySetting(config, "diff.status.modes.snapshot.shadowDrivers", "parcel");
        expect(config.diff.status.shadow.modes).toEqual(["snapshot", "narrow-git"]);
        expect(config.diff.status.modes.snapshot.shadowDrivers).toEqual(["parcel"]);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "diff.status.active.read", "fsmonitor")).toThrow();
    });
});

describe("the status seam", () => {
    let repo: TestRepo;

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "hook-status-modes-" });
        await repo.commitMany({ files: { "a.txt": "a\n", "b.txt": "b\n" }, message: "base" });
        appendFileSync(join(repo.dir, "a.txt"), "edit\n");
        writeFileSync(join(repo.dir, "new.txt"), "new\n");
    });

    afterAll(() => {
        repo.cleanup();
    });

    it("the default config returns the Git reads at once: no arm, no mode load, no recorder", async () => {
        const recorder = memoryRecorder();
        const reads = await prepareStatus({
            phase: "pre",
            roots: [{ root: repo.dir, head: null }],
            need: "all",
            call,
            config: DEFAULT_HOOKS_CONFIG.diff.status,
            recorder,
        });
        expect(recorder.events).toEqual([]);
        expect(reads.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
        expect(gitReads("deletions").read(repo.dir).entries).toEqual(statusOf(repo.dir, { trackedOnly: true }).entries);
    });

    it("an active arm that answers unavailable gives the Git view", async () => {
        const reads = await prepareStatus({
            phase: "pre",
            roots: [{ root: repo.dir, head: null }],
            need: "all",
            call,
            config: statusConfig((config) => {
                config.active.write = "snapshot";
            }),
        });
        expect(reads.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
    });

    it("a shadow arm that lacks one dirty entry is recorded as missing-dirty and changes nothing in the view", async () => {
        const recorder = memoryRecorder();
        const reads = await prepareStatus({
            phase: "pre",
            roots: [{ root: repo.dir, head: null }],
            need: "all",
            call,
            config: statusConfig((config) => {
                config.shadow.modes = ["narrow-git"];
            }),
            recorder,
            arms: {
                active: gitMode.primary({}),
                reference: gitMode.primary({}),
                shadow: [dropFirst, unbuiltArm("snapshot:watchman", "snapshot")],
            },
        });
        expect(reads.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
        const cpu = recorder.events.filter((event) => event.metric === "hook.status.cpu_ms");
        expect(cpu.map((event) => [event.dims.arm, event.dims.role, event.dims.outcome, event.dims.parity])).toEqual([
            ["git", "reference", "answered", "none"],
            ["drop-first", "shadow", "answered", "missing-dirty"],
            ["snapshot:watchman", "shadow", "fallback", "none"],
        ]);
    });

    it("pre marks follow their roots when post roots are reordered", async () => {
        const observations: Array<[string, string | null]> = [];
        const reference: StatusArm = {
            id: "git",
            mode: "git",
            observe: async () => ({
                state: "ok",
                view: { head: null, entries: [] },
                mark: null,
                source: "fixture",
                cost: { cpuMs: 0, wallMs: 0, gitSpawns: 0, serviceCpuMs: null, fullStatus: false },
            }),
        };
        const active: StatusArm = {
            ...reference,
            id: "root-marks",
            mode: "narrow-git",
            observe: async (request) => {
                observations.push([request.root, request.mark]);
                const answer = await reference.observe(request);
                return answer.state === "ok" ? { ...answer, mark: request.root } : answer;
            },
        };
        const config = statusConfig((value) => {
            value.active.write = "narrow-git";
        });
        const roots = [repo.dir, join(repo.dir, "second")].map((root) => ({ root, head: null }));
        const invocation = { ...call, toolUseId: "toolu_root_marks" };
        const shared = {
            need: "all" as const,
            call: invocation,
            config,
            arms: { active, reference, shadow: [] },
            recorder: memoryRecorder(),
        };
        await prepareStatus({ ...shared, phase: "pre", roots });
        await prepareStatus({ ...shared, phase: "post", roots: [...roots].reverse() });
        expect(observations).toEqual([
            [roots[0].root, null],
            [roots[1].root, null],
            [roots[1].root, roots[1].root],
            [roots[0].root, roots[0].root],
        ]);
    });

    it("a shadow arm past the budget is skipped", async () => {
        const recorder = memoryRecorder();
        await prepareStatus({
            phase: "pre",
            roots: [{ root: repo.dir, head: null }],
            need: "all",
            call,
            config: statusConfig((config) => {
                config.shadow.modes = ["narrow-git"];
                config.shadow.budgetMs = 0;
            }),
            recorder,
            arms: { active: gitMode.primary({}), reference: gitMode.primary({}), shadow: [dropFirst] },
        });
        const shadow = recorder.events.find((event) => event.dims.role === "shadow");
        expect(shadow?.dims.outcome).toBe("skipped");
        expect(shadow?.dims.reason).toBe("budget");
    });

    it("a sampled boundary reads the arms one at a time, in an order rotated per call, and records each slot", async () => {
        const reads: string[] = [];
        let running = 0;
        let overlapped = false;
        const fixed = (id: string): StatusArm => ({
            id,
            mode: "narrow-git",
            observe: async () => {
                running += 1;
                overlapped ||= running > 1;
                reads.push(id);
                await Bun.sleep(1);
                running -= 1;
                return {
                    state: "ok",
                    view: { head: null, entries: [] },
                    mark: null,
                    source: "fixture",
                    cost: { cpuMs: 1, wallMs: 1, gitSpawns: 0, serviceCpuMs: null, fullStatus: false },
                };
            },
        });
        const reference = { ...fixed("git"), mode: "git" as const };
        const shadow = [fixed("a"), fixed("b")];
        const firsts = new Set<string>();
        const recorder = memoryRecorder();

        // The order comes from a hash that also holds the random repository path: 12 calls missed one of the three arms
        // in about one run of 40, 48 calls in about one of 100 million.
        for (let index = 0; index < 48; index++) {
            reads.length = 0;
            const before = recorder.events.length;
            await prepareStatus({
                phase: "pre",
                roots: [{ root: repo.dir, head: null }],
                need: "all",
                call: { ...call, toolUseId: `toolu_rotate_${index}` },
                config: statusConfig((config) => {
                    config.shadow.modes = ["narrow-git"];
                }),
                recorder,
                arms: { active: reference, reference, shadow },
            });
            expect([...reads].sort()).toEqual(["a", "b", "git"]);
            firsts.add(reads[0]);
            // Each arm's recorded slot is the place it was read in, not the place it is reported in.
            const boundary = recorder.events.slice(before).filter((event) => event.metric === "hook.status.cpu_ms");
            expect(boundary).toHaveLength(3);

            for (const event of boundary) {
                expect(event.dims.slot).toBe(reads.indexOf(String(event.dims.arm)));
            }
        }

        expect(overlapped).toBe(false);
        expect([...firsts].sort()).toEqual(["a", "b", "git"]);
        const slots = recorder.events
            .filter((event) => event.metric === "hook.status.cpu_ms")
            .map((event) => event.dims.slot);
        expect(new Set(slots)).toEqual(new Set([0, 1, 2]));
        expect(rotated(["x", "y", "z"], 4)).toEqual(["y", "z", "x"]);
        expect(rotated([], 3)).toEqual([]);
    });

    it("armsFor turns config into arms through the table only", async () => {
        const arms = await armsFor(
            statusConfig((config) => {
                config.active.read = "snapshot";
                config.shadow.modes = ["snapshot", "git"];
                config.modes.snapshot.shadowDrivers = ["parcel"];
            }),
            "read"
        );
        expect(arms.active.id).toBe("snapshot:watchman");
        expect(arms.reference.id).toBe("git");
        expect(arms.shadow.map((arm) => arm.id)).toEqual(["snapshot:parcel"]);
        expect(Object.keys(STATUS_MODES)).toEqual(["git", "snapshot", "narrow-git"]);
    });
});

describe("parity and eligibility", () => {
    const entry = (path: string, worktree: string) => ({ kind: "changed" as const, path, index: ".", worktree });

    it("classifies differences against the reference", () => {
        const reference = { head: "a", entries: [entry("x", "M"), entry("y", "D")] };
        expect(compareToReference({ need: "all", phase: "pre", reference, got: reference }).parity).toBe("same");
        expect(
            compareToReference({ need: "all", phase: "pre", reference, got: { head: "a", entries: [entry("y", "D")] } })
                .parity
        ).toBe("missing-dirty");
        expect(
            compareToReference({
                need: "deletions",
                phase: "pre",
                reference,
                got: { head: "a", entries: [entry("y", "D")] },
            }).parity
        ).toBe("same");
        expect(
            compareToReference({
                need: "all",
                phase: "pre",
                reference,
                got: { head: "a", entries: [entry("y", "D"), entry("x", "M")] },
            }).parity
        ).toBe("order");
        expect(
            compareToReference({ need: "all", phase: "pre", reference, got: { ...reference, head: null } }).parity
        ).toBe("head");
        expect(
            compareToReference({
                need: "all",
                phase: "pre",
                reference: { head: null, entries: [] },
                got: { head: null, entries: [] },
            }).parity
        ).toBe("same");
        expect(PARITY_CLASSES).toContain("unconfirmed");
    });

    it("a path that is both deleted in the index and untracked on disk is matched entry by entry", () => {
        const deleted = { kind: "changed" as const, path: "AGENTS.md", index: "D", worktree: "." };
        const untracked = { kind: "untracked" as const, path: "AGENTS.md", index: "?", worktree: "?" };
        const reference = { head: "a", entries: [deleted, untracked] };
        expect(compareToReference({ need: "all", phase: "pre", reference, got: reference }).parity).toBe("same");
        const lost = compareToReference({
            need: "all",
            phase: "pre",
            reference,
            got: { head: "a", entries: [untracked] },
        });
        expect([lost.parity, lost.differences]).toEqual([
            "missing-dirty",
            [{ path: "AGENTS.md", reference: "D.", got: null }],
        ]);
    });

    it("a collapse or a cookie explains a difference only for untracked paths that one view lacks", () => {
        const untracked = (path: string) => ({ kind: "untracked" as const, path, index: "?", worktree: "?" });
        const causeOf = (reference: StatusEntry[], got: StatusEntry[]) =>
            compareToReference({
                need: "all",
                phase: "pre",
                reference: { head: "a", entries: reference },
                got: { head: "a", entries: got },
            }).cause;

        expect(causeOf([untracked("dir/")], [untracked("dir/a.txt"), untracked("dir/b.txt")])).toBe(
            "untracked-collapse"
        );
        expect(causeOf([entry("dir/a.txt", "M")], [untracked("dir/")])).toBeNull();
        expect(causeOf([], [untracked(".watchman-cookie-host-1-2")])).toBe("watchman-cookie");
        expect(causeOf([entry(".watchman-cookie-host-1-2", "M")], [])).toBeNull();
        expect(causeOf([], [untracked(".watchman-cookie-archive/report.txt")])).toBeNull();
    });

    it("a background job, a detached writer and a test process use Git only", () => {
        expect(statusEligible({ ...call, command: "sleep 5 &" }, { background: false, deferred: false })).toBe(false);
        expect(statusEligible({ ...call, command: "nohup make" }, { background: false, deferred: false })).toBe(false);
        expect(statusEligible(call, { background: true, deferred: false })).toBe(false);
        expect(statusEligible({ ...call, command: "a && b" }, { background: false, deferred: false })).toBe(false);
    });
});

describe("the narrow-git mode", () => {
    let repo: TestRepo;

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "hook-status-narrow-" });
        await repo.commitMany({ files: { "a.txt": "a\n", "b.txt": "b\n", "held.txt": "held\n" }, message: "base" });
        appendFileSync(join(repo.dir, "a.txt"), "edit\n");
    });

    afterAll(() => {
        repo.cleanup();
    });

    const request = (root: string, phase: "pre" | "post" = "pre") => ({
        phase,
        root,
        need: "all" as const,
        head: null,
        mark: null,
    });

    it("admits once, then answers from the narrow reads with no git status, and a git add admits again", async () => {
        const arm = narrowGitMode.primary({});
        const first = await arm.observe(request(repo.dir));
        expect(first.state === "ok" && first.source).toBe("admission");
        expect(first.state === "ok" && first.view.entries).toEqual(statusOf(repo.dir).entries);

        const counted = await withSpawnCounter(() => arm.observe(request(repo.dir)));
        expect(counted.result.state === "ok" && counted.result.source).toBe("narrow");
        expect(counted.spawns.length).toBe(3);
        expect(counted.spawns.some((spawn) => spawn.cmd.includes("status"))).toBe(false);
        expect(counted.result.state === "ok" && counted.result.view.entries.map((entry) => entry.path)).toEqual([
            "a.txt",
        ]);

        await repo.git(["add", "a.txt"]);
        const staged = await arm.observe(request(repo.dir));
        expect(staged.state === "ok" && staged.source).toBe("admission");
        const refused = await arm.observe(request(repo.dir));
        expect(refused.state === "unavailable" && refused.reason).toBe("refused-staged");
        await repo.git(["reset", "-q", "a.txt"]);
    });

    it("a read-only read (modes try) writes no admission record; a normal read writes one", async () => {
        const fixture = await TestRepo.create({ prefix: "narrow-read-only-" });
        try {
            await fixture.commitMany({ files: { "a.txt": "a\n" }, message: "base" });
            appendFileSync(join(fixture.dir, "a.txt"), "edit\n");
            const arm = narrowGitMode.primary({});
            const readOnly = { ...request(fixture.dir), readOnly: true };

            await arm.observe(readOnly);
            const again = await arm.observe(readOnly);
            expect(again.state === "ok" && again.source).toBe("admission");

            await arm.observe(request(fixture.dir));
            const narrowed = await arm.observe(request(fixture.dir));
            expect(narrowed.state === "ok" && narrowed.source).toBe("narrow");
        } finally {
            fixture.cleanup();
        }
    });

    it("narrow reads honor configured untracked modes", async () => {
        const fixture = await TestRepo.create({ prefix: "narrow-untracked-" });
        try {
            await fixture.commitMany({ files: { "tracked.txt": "base" }, message: "base" });
            fixture.write({ file: "fresh/a.txt", content: "a" });
            fixture.write({ file: "fresh/b.txt", content: "b" });
            for (const mode of ["no", "normal", "all"]) {
                await fixture.git(["config", "status.showUntrackedFiles", mode]);
                const narrow = readNarrowStatus(fixture.dir, { need: "all" });
                expect(narrow.ok).toBe(true);
                expect(narrow.ok && narrow.value).toEqual(statusOf(fixture.dir).entries);
            }
        } finally {
            fixture.cleanup();
        }
    });

    it("a write to a clean tracked file that stays open is in the pre view", async () => {
        const arm = narrowGitMode.primary({});
        await arm.observe(request(repo.dir));
        const fd = openSync(join(repo.dir, "held.txt"), "a");

        try {
            writeSync(fd, "A\n");
            fsyncSync(fd);
            const pre = await arm.observe(request(repo.dir));
            writeSync(fd, "B\n");
            fsyncSync(fd);
            const post = await arm.observe(request(repo.dir, "post"));
            expect(pre.state === "ok" && pre.view.entries.map((entry) => entry.path)).toContain("held.txt");
            expect(post.state === "ok" && post.view.entries.map((entry) => entry.path)).toContain("held.txt");
        } finally {
            closeSync(fd);
        }
    });
});

describe("the snapshot mode", () => {
    let repo: TestRepo;
    let dir: string;
    let stop: () => Promise<void> = async () => {};
    const settings = {
        driver: "watchman" as const,
        shadowDrivers: ["parcel" as const],
        deadlineMs: 3_000,
        fenceMs: 500,
        releaseIdleMinutes: 30,
    };

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "hook-status-snapshot-" });
        await repo.commitMany({ files: { "a.txt": "a\n" }, message: "base" });
        appendFileSync(join(repo.dir, "a.txt"), "edit\n");
        dir = realpathSync(mkdtempSync("/tmp/gtst-"));
        const started = await startGenesisToolsService({
            dir,
            idleMs: 60_000,
            worktree: createWorktreeService({ drivers: { watchman: fakeDriver(), parcel: fakeDriver() } }),
        });

        if (started.status !== "started") {
            throw new Error("the isolated service did not start");
        }

        stop = async () => {
            started.host.stop("test over");
            await started.host.stopped;
        };
    });

    afterAll(async () => {
        await stop();
        repo.cleanup();
        rmSync(dir, { recursive: true, force: true });
    });

    it("pre writes a mark per arm, post sends it, and a stopped service gives the Git view", async () => {
        const watchman = snapshotArm("watchman", settings, { serviceDir: dir });
        const parcel = snapshotArm("parcel", settings, { serviceDir: dir });
        const warm = { phase: "pre" as const, root: repo.dir, need: "all" as const, head: null, mark: null };

        for (const arm of [watchman, parcel]) {
            let answer = await arm.observe(warm);

            for (let tries = 0; tries < 50 && answer.state !== "ok"; tries++) {
                await Bun.sleep(100);
                answer = await arm.observe(warm);
            }

            expect(answer.state).toBe("ok");

            // The hook's CPU for the call plus the service's, never the 0 it recorded before.
            if (answer.state === "ok") {
                expect(answer.cost.serviceCpuMs).not.toBeNull();
                expect(answer.cost.cpuMs).toBeGreaterThan(answer.cost.serviceCpuMs ?? 0);
            }
        }

        const snapshotCall = { ...call, toolUseId: "toolu_snapshot_1" };
        const arms = { active: watchman, reference: gitMode.primary({}), shadow: [parcel] };
        const config = statusConfig((value) => {
            value.active.write = "snapshot";
        });
        const roots = [{ root: repo.dir, head: null }];
        const pre = await prepareStatus({ phase: "pre", roots, need: "all", call: snapshotCall, config, arms });
        expect(pre.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
        const marksPath = join(callDir("claude", snapshotCall.sessionId, snapshotCall.toolUseId), "status-marks.json");
        const marks = SafeJSON.parse(readFileSync(marksPath, "utf8"), { strict: true });
        expect(marks.v).toBe(2);
        expect(marks.arms["snapshot:watchman"][repo.dir].startsWith("v1:watchman:")).toBe(true);
        expect(marks.arms["snapshot:parcel"][repo.dir].startsWith("v1:parcel:")).toBe(true);

        const recorder = memoryRecorder();
        const post = await prepareStatus({
            phase: "post",
            roots,
            need: "all",
            call: snapshotCall,
            config,
            arms,
            recorder,
        });
        expect(post.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
        // The active arm answered at post, so it had its mark from pre (without one it falls back with `no-mark`).
        const active = recorder.events.find(
            (event) => event.metric === "hook.status.cpu_ms" && event.dims.role === "active"
        );
        expect([active?.dims.outcome, active?.dims.parity]).toEqual(["answered", "same"]);
        const shadow = recorder.events.find(
            (event) => event.metric === "hook.status.cpu_ms" && event.dims.arm === "snapshot:parcel"
        );
        expect([shadow?.dims.outcome, shadow?.dims.parity]).toEqual(["answered", "same"]);

        await stop();
        stop = async () => {};
        const stopped = await watchman.observe({ ...warm, phase: "post" });
        expect(stopped.state === "unavailable" && stopped.reason).toBe("no-service");
        const fallback = await prepareStatus({ phase: "post", roots, need: "all", call: snapshotCall, config, arms });
        expect(fallback.read(repo.dir).entries).toEqual(statusOf(repo.dir).entries);
    });
});

describe("the report and the gates", () => {
    let id = 0;
    const event = (options: {
        arm: string;
        mode: string;
        phase: "pre" | "post";
        need: "all" | "deletions";
        parity: string;
        outcome?: string;
        reason?: string | null;
        cause?: string | null;
        call: string;
        at: number;
        differences?: Array<{ path: string; reference: string | null; got: string | null }>;
        fullStatus?: boolean;
    }): MetricEventRow => ({
        id: ++id,
        at: options.at,
        value: 12,
        dims: {
            arm: options.arm,
            mode: options.mode,
            role: options.arm === "git" ? "reference" : "shadow",
            phase: options.phase,
            need: options.need,
            outcome: options.outcome ?? "answered",
            reason: options.reason ?? null,
            parity: options.parity,
            cause: options.cause ?? null,
            harness: "claude",
            root: "r1",
            linked: false,
        },
        context: {
            session: "s",
            toolUseId: options.call,
            fullStatus: options.fullStatus ?? false,
            differences: options.differences ?? [],
        },
    });
    const day = 86_400_000;
    const cpu = [
        event({ arm: "git", mode: "git", phase: "pre", need: "all", parity: "none", call: "a", at: 0 }),
        event({
            arm: "snapshot:watchman",
            mode: "snapshot",
            phase: "pre",
            need: "all",
            parity: "same",
            call: "a",
            at: 0,
        }),
        event({
            arm: "snapshot:watchman",
            mode: "snapshot",
            phase: "pre",
            need: "all",
            parity: "missing-dirty",
            call: "b",
            at: day,
            differences: [{ path: "src/held.ts", reference: ".M", got: null }],
        }),
        event({
            arm: "snapshot:watchman",
            mode: "snapshot",
            phase: "post",
            need: "all",
            parity: "none",
            outcome: "fallback",
            reason: "fence-timeout",
            call: "b",
            at: day,
        }),
    ];

    it("a recorded missing-dirty at a writer's pre fails its gate, and the unexplained difference comes first", () => {
        const report = reportFromEvents({ cpu, wall: [] });
        const arm = report.arms.find((row) => row.arm === "snapshot:watchman");
        expect(arm?.calls).toBe(2);
        expect(arm?.observations).toBe(3);
        expect(arm?.answered).toBe(2);
        expect(arm?.missingDirtyAtWriterPre).toBe(1);
        expect(arm?.unexplained).toBe(1);
        expect(arm?.reasons).toEqual({ "fence-timeout": 1 });
        expect(arm?.days).toBe(1);
        const gates = arm ? gateRows(arm) : [];
        expect(gates.find((gate) => gate.id === "missing-dirty")).toMatchObject({ value: 1, holds: false });
        expect(gates.find((gate) => gate.id === "cpu")).toMatchObject({ value: null, holds: null });
        expect(report.differences[0]).toEqual({
            arm: "snapshot:watchman",
            cause: null,
            count: 1,
            examples: ["src/held.ts"],
        });
        const git = report.arms.find((row) => row.arm === "git");
        expect(git ? gateRows(git) : null).toEqual([]);
    });

    it("the full-status gate reads the unrounded share: 3,004 full reads in 10,000 calls fails", () => {
        const rows = Array.from({ length: 10_000 }, (_, i) =>
            event({
                arm: "snapshot:watchman",
                mode: "snapshot",
                phase: "pre",
                need: "all",
                parity: "same",
                call: `c${i}`,
                at: 0,
                fullStatus: i < 3_004,
            })
        );
        const arm = reportFromEvents({ cpu: rows, wall: [] }).arms.find((row) => row.arm === "snapshot:watchman");

        expect(arm?.fullStatusPerCall).toBeCloseTo(0.3004, 6);
        expect((arm ? gateRows(arm) : []).find((gate) => gate.id === "full-status")).toMatchObject({ holds: false });
    });

    it("the cost spreads count answered reads only, not a budget skip at 0 ms", () => {
        const wall = (value: number, outcome: string): MetricEventRow => ({
            ...event({
                arm: "narrow-git",
                mode: "narrow-git",
                phase: "pre",
                need: "all",
                parity: "same",
                outcome,
                call: "w",
                at: 0,
            }),
            value,
        });
        const skipped = {
            ...wall(0, "skipped"),
            dims: { ...wall(0, "skipped").dims, parity: "none", reason: "budget" },
        };
        const report = reportFromEvents({
            cpu: [wall(90, "answered"), wall(100, "answered"), skipped, skipped, skipped],
            wall: [wall(90, "answered"), wall(100, "answered"), skipped, skipped, skipped],
        });
        const arm = report.arms.find((row) => row.arm === "narrow-git");
        expect(arm?.skipped).toBe(3);
        expect(arm?.cpuMs.p50).toBeGreaterThanOrEqual(90);
        expect(arm?.wallMs.p50).toBeGreaterThanOrEqual(90);
        expect(arm?.phases.pre.observations).toBe(2);
    });

    it("a narrow-git answer from the admission scan is not an admitted write", () => {
        const answered = (call: string, source: string) => {
            const row = event({
                arm: "narrow-git",
                mode: "narrow-git",
                phase: "pre",
                need: "all",
                parity: "same",
                call,
                at: 0,
            });

            return { ...row, dims: { ...row.dims, source } };
        };
        const report = reportFromEvents({ cpu: [answered("a", "narrow"), answered("b", "admission")], wall: [] });

        expect(report.arms.find((row) => row.arm === "narrow-git")?.admitted).toEqual({ reads: 0, writes: 1 });
    });

    it("buildStatusReport pages the events newest first and drops the rows it saw twice", async () => {
        // One full page and two more rows. The last rows of the first page and the first of the second share a time.
        const rows = Array.from({ length: 10_002 }, (_, index) =>
            event({
                arm: "narrow-git",
                mode: "narrow-git",
                phase: "pre",
                need: "all",
                parity: "same",
                call: `page-${index}`,
                at: index < 3 ? 1_000 : 1_000 + index,
            })
        ).reverse();
        const asked: Array<number | undefined> = [];
        const report = await buildStatusReport({
            since: 0,
            read: async (query) => {
                asked.push(query.until);
                const matching = query.metric.endsWith("cpu_ms")
                    ? rows.filter((row) => query.until === undefined || row.at < query.until)
                    : [];
                return { project: query.project, metric: query.metric, known: true, rows: matching.slice(0, 10_000) };
            },
        });

        expect(asked).toEqual([undefined, rows[9_999].at + 1, undefined]);
        expect(report.arms.map((row) => [row.arm, row.observations])).toEqual([["narrow-git", 10_002]]);
    });
});
