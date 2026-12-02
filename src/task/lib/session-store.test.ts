import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadTaskToolConfig, saveTaskToolConfig } from "@app/task/lib/config";
import { describeLostWorker, pollSessionExit, superviseDetachedRun } from "@app/task/lib/detached-run";
import { formatSessionState } from "@app/task/lib/format-session-state";
import { jsonlPath, sessionFilePaths, workerLogPath } from "@app/task/lib/paths";
import { TaskSessionStore } from "@app/task/lib/session-store";
import { recordStartFailure } from "@app/task/lib/start-failure";
import { SafeJSON } from "@genesiscz/utils/json";
import { readJsonlFile } from "@genesiscz/utils/log-session/jsonl-reader";
import type { JsonlExitRecord } from "@genesiscz/utils/log-session/types";
import { Storage } from "@genesiscz/utils/storage/storage";

describe("TaskSessionStore.resolveRunSessionName", () => {
    it("uses requested name when no session files exist", async () => {
        const store = new TaskSessionStore();
        const resolved = await store.resolveRunSessionName("metro-fresh");

        expect(resolved).toEqual({ session: "metro-fresh", requested: "metro-fresh", renamed: false });
    });

    it("suffixes datetime when session jsonl already exists", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        writeFileSync(jsonlPath("metro-dup"), '{"type":"meta"}\n');

        const resolved = await store.resolveRunSessionName("metro-dup");

        expect(resolved.requested).toBe("metro-dup");
        expect(resolved.renamed).toBe(true);
        expect(resolved.session).toMatch(/^metro-dup-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
        expect(resolved.session).not.toBe("metro-dup");
    });

    it("listRelatedSessionNames matches base and collision-suffixed sessions (eval2 bug #6)", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        writeFileSync(jsonlPath("eval2-dup"), '{"type":"meta"}\n');
        writeFileSync(jsonlPath("eval2-dup-2026-05-26_14-30-22"), '{"type":"meta"}\n');
        writeFileSync(jsonlPath("eval2-dup-unrelated"), '{"type":"meta"}\n');

        const related = await store.listRelatedSessionNames("eval2-dup-2026-05-26_14-30-22", "eval2-dup");

        expect(related).toEqual(["eval2-dup", "eval2-dup-2026-05-26_14-30-22"]);
        expect(related).not.toContain("eval2-dup-unrelated");
    });

    it("prepareSession does not truncate an existing session", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const existingPath = jsonlPath("metro-keep");
        writeFileSync(existingPath, '{"type":"line","seq":1,"text":"keep me"}\n');

        const resolved = await store.resolveRunSessionName("metro-keep");
        await store.prepareSession({
            name: resolved.session,
            command: "echo hi",
            mode: "pipe",
            cwd: "/tmp",
        });

        expect(existsSync(existingPath)).toBe(true);
        expect(await Bun.file(existingPath).text()).toContain("keep me");
    });

    it("reconcileSessionState reads exit record from jsonl when meta is stale", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "metro-reconcile";
        writeFileSync(
            jsonlPath(name),
            `${[
                '{"type":"meta","session":"metro-reconcile"}',
                '{"type":"exit","code":0,"durationMs":1200,"ts":"2026-05-26T00:00:00.000Z"}',
            ].join("\n")}\n`
        );
        await store.prepareSession({
            name,
            command: "echo hi",
            mode: "pipe",
            cwd: "/tmp",
        });

        const reconciled = await store.reconcileSessionState(name);

        expect(reconciled?.exitCode).toBe(0);
        expect(reconciled?.durationMs).toBe(1200);
    });

    it("reconcileSessionState rescues a live pid whose command line drifted after start (shell exec / retitle), using pidStartedAt", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "metro-rescue-live";
        await store.prepareSession({ name, command: "sleep 2", mode: "pipe", cwd: "/tmp" });

        const child = Bun.spawn(["bash", "-c", "sleep 2"], {
            stdout: "ignore",
            stderr: "ignore",
            stdin: "ignore",
            env: process.env,
        });
        try {
            await store.updatePid(name, child.pid);

            // Simulate the exact failure mode: the command captured at spawn time
            // ("bash -c …") no longer matches what `ps` reports for the SAME,
            // still-alive pid (a shell execs in place, or the CLI retitles
            // itself). pidStartedAt is untouched — it is what should rescue this.
            const meta = await store.getSessionMeta(name);
            expect(meta).not.toBeNull();
            if (meta) {
                meta.pidCommand = "totally-different-command --that-ps-will-never-report";
                store.writeSessionMeta(meta);
            }

            const reconciled = await store.reconcileSessionState(name);

            expect(reconciled?.exitCode).toBeUndefined();
            expect(reconciled?.stopped).toBeUndefined();
            // Self-healed to the live command, so the NEXT check compares against reality.
            expect(reconciled?.pidCommand).not.toBe("totally-different-command --that-ps-will-never-report");
        } finally {
            child.kill();
            await child.exited;
        }
    });

    it("reconcileSessionState still marks exited when the start time ALSO disagrees (pid-reuse protection stays)", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "metro-rescue-reject";
        await store.prepareSession({ name, command: "echo hi", mode: "pipe", cwd: "/tmp" });

        // A live pid (our own test process — never signalled, only inspected)
        // with a mismatched command AND a start time nowhere near its real one.
        const meta = await store.getSessionMeta(name);
        expect(meta).not.toBeNull();
        if (meta) {
            meta.pid = process.pid;
            meta.pidCommand = "definitely-not-the-bun-test-runner";
            meta.pidStartedAt = Date.now() - 999_999_999;
            store.writeSessionMeta(meta);
        }

        const reconciled = await store.reconcileSessionState(name);

        expect(reconciled?.exitCode).toBe(130);
    });

    it("markStopped short-circuits reconcileSessionState — a stopped session is never re-derived from a pid check", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "metro-stopped-lock";
        await store.prepareSession({ name, command: "sleep 2", mode: "pipe", cwd: "/tmp" });

        const meta = await store.getSessionMeta(name);
        expect(meta).not.toBeNull();
        if (meta) {
            // A pid that unambiguously reads as dead, so a reconcile that did NOT
            // short-circuit would try to "fix" this into exitCode 130.
            meta.pid = 999_999;
            store.writeSessionMeta(meta);
        }

        await store.markStopped({ name, durationMs: 4200 });

        const reconciled = await store.reconcileSessionState(name);

        expect(reconciled?.stopped).toBe(true);
        expect(reconciled?.exitCode).toBeUndefined();
        expect(reconciled?.durationMs).toBe(4200);
    });

    it("reconcileSessionState synthesizes meta from jsonl-only sessions", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "dash-artifact";
        writeFileSync(
            jsonlPath(name),
            `${[
                '{"type":"meta","session":"dash-artifact","command":"test","mode":"pipe","cwd":"/tmp","startedAt":"2026-05-26T00:00:00.000Z"}',
                '{"type":"exit","code":42,"durationMs":500,"ts":"2026-05-26T00:00:01.000Z"}',
            ].join("\n")}\n`
        );

        const reconciled = await store.reconcileSessionState(name);

        expect(reconciled?.exitCode).toBe(42);
        expect(reconciled?.command).toBe("test");
    });
});

describe("TaskSessionStore session reuse helpers", () => {
    it("getLastLineSeq returns max seq from line records", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "reuse-seq";
        writeFileSync(
            jsonlPath(name),
            `${[
                '{"type":"meta","session":"reuse-seq"}',
                '{"type":"line","seq":1,"out":"stdout","ts":1,"text":"a"}',
                '{"type":"line","seq":3,"out":"stdout","ts":2,"text":"b"}',
            ].join("\n")}\n`
        );

        expect(await store.getLastLineSeq(name)).toBe(3);
    });

    it("getLastLineSeq returns 0 when no line records exist", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        writeFileSync(jsonlPath("reuse-empty"), '{"type":"meta","session":"reuse-empty"}\n');

        expect(await store.getLastLineSeq("reuse-empty")).toBe(0);
    });

    it("clearSessionLogs truncates log files and removes meta", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "reuse-clear";
        const paths = sessionFilePaths(name);
        writeFileSync(paths.jsonl, '{"type":"line","seq":1,"out":"stdout","ts":1,"text":"old"}\n');
        writeFileSync(paths.uiJsonl, '{"type":"line","seq":1,"text":"old"}\n');
        writeFileSync(paths.stdout, "old\n");
        writeFileSync(paths.stderr, "err\n");
        await store.prepareSession({
            name,
            command: "old",
            mode: "pipe",
            cwd: "/tmp",
        });

        await store.clearSessionLogs(name);

        expect(await Bun.file(paths.jsonl).text()).toBe("");
        expect(await Bun.file(paths.uiJsonl).text()).toBe("");
        expect(await Bun.file(paths.stdout).text()).toBe("");
        expect(await Bun.file(paths.stderr).text()).toBe("");
        expect(existsSync(paths.meta)).toBe(false);
    });

    it("removes the previous exit before a supervised run starts polling", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        await store.clearSessionExit("supervised-new");
        expect(existsSync(jsonlPath("supervised-new"))).toBe(false);
        const session = "supervised-reuse";
        const file = jsonlPath(session);
        writeFileSync(
            file,
            '{"type":"line","seq":1,"out":"stdout","ts":1,"text":"old output"}\n' +
                '{"type":"exit","code":9,"durationMs":60000,"ts":"2026-01-01T00:00:00.000Z"}\n'
        );
        await store.clearSessionExit(session);
        const persisted = readFileSync(file, "utf8");
        expect(persisted).toContain("old output");
        expect(persisted).not.toContain('"type":"exit"');
        const waiting = pollSessionExit(session, 100);
        const exit: JsonlExitRecord = { type: "exit", code: 0, durationMs: 123, ts: "2026-01-02T00:00:00.000Z" };
        fs.appendFileSync(file, `${SafeJSON.stringify(exit)}\n`);
        expect(await waiting).toEqual(exit);
    });

    it("prepareSessionReuseContinue strips exit records and clears exited meta", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "reuse-continue";
        writeFileSync(
            jsonlPath(name),
            `${[
                '{"type":"meta","session":"reuse-continue"}',
                '{"type":"line","seq":2,"out":"stdout","ts":1,"text":"keep"}',
                '{"type":"exit","code":0,"durationMs":100,"ts":"2026-05-26T00:00:00.000Z"}',
            ].join("\n")}\n`
        );
        await store.prepareSession({
            name,
            command: "old",
            mode: "pipe",
            cwd: "/tmp",
        });
        await store.markExited({ name, exitCode: 0, durationMs: 100 });

        await store.prepareSessionReuseContinue({
            name,
            command: "new",
            mode: "pty",
            cwd: "/work",
        });

        const text = await Bun.file(jsonlPath(name)).text();
        expect(text).toContain('"seq":2');
        expect(text).not.toContain('"type":"exit"');

        const meta = await store.getSessionMeta(name);
        expect(meta?.command).toBe("new");
        expect(meta?.mode).toBe("pty");
        expect(meta?.exitCode).toBeUndefined();
        expect(meta?.pid).toBeUndefined();
    });

    it("clearOlderThanSeq removes lines with seq <= threshold from jsonl and ui jsonl", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const name = "reuse-trim";
        const paths = sessionFilePaths(name);
        writeFileSync(
            paths.jsonl,
            `${[
                '{"type":"meta","session":"reuse-trim"}',
                '{"type":"line","seq":1,"out":"stdout","ts":1,"text":"drop"}',
                '{"type":"line","seq":2,"out":"stdout","ts":2,"text":"drop"}',
                '{"type":"line","seq":3,"out":"stdout","ts":3,"text":"keep"}',
            ].join("\n")}\n`
        );
        writeFileSync(
            paths.uiJsonl,
            `${[
                '{"type":"line","seq":1,"text":"drop"}',
                '{"type":"line","seq":2,"text":"drop"}',
                '{"type":"line","seq":3,"text":"keep"}',
            ].join("\n")}\n`
        );

        const removed = await store.clearOlderThanSeq(name, 2);

        expect(removed).toBe(2);
        const records = await Bun.file(paths.jsonl).text();
        expect(records).toContain('"seq":3');
        expect(records).not.toContain('"seq":1');
        expect(records).not.toContain('"seq":2');

        const uiRecords = await Bun.file(paths.uiJsonl).text();
        expect(uiRecords).toContain('"seq":3');
        expect(uiRecords).not.toContain('"seq":1');
    });

    it("listSessionNames ignores dashboard ui jsonl mirrors", async () => {
        const store = new TaskSessionStore();
        const dir = await store.getSessionsDir();
        const name = "list-names-canonical-only";
        writeFileSync(join(dir, `${name}.jsonl`), '{"type":"meta"}\n');
        writeFileSync(join(dir, `${name}.ui.jsonl`), '{"type":"line","seq":1}\n');
        writeFileSync(join(dir, "orphan.ui.jsonl"), '{"type":"line","seq":1}\n');

        const names = await store.listSessionNames();

        expect(names).toContain(name);
        expect(names).not.toContain(`${name}.ui`);
        expect(names).not.toContain("orphan.ui");
    });
});

describe("TaskSessionStore.deleteSession", () => {
    it("removes every sidecar when another process deleted one between the check and the unlink", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        const paths = sessionFilePaths("raced");
        for (const path of [paths.jsonl, paths.uiJsonl, paths.stdout, paths.stderr, paths.meta]) {
            writeFileSync(path, "x");
        }

        const unlink = fs.unlinkSync;
        const spy = spyOn(fs, "unlinkSync").mockImplementation((path) => {
            unlink(path);
            if (path === paths.jsonl) {
                throw Object.assign(new Error(`ENOENT: no such file or directory, unlink '${path}'`), {
                    code: "ENOENT",
                });
            }
        });

        try {
            await store.deleteSession("raced");
        } finally {
            spy.mockRestore();
        }

        expect([paths.jsonl, paths.uiJsonl, paths.stdout, paths.stderr, paths.meta].filter(existsSync)).toEqual([]);
    });
});

describe("saveTaskToolConfig", () => {
    it("keeps the recentSession key the session store wrote into the same config file", async () => {
        const path = new Storage("task").getConfigPath();
        await new TaskSessionStore().setRecentSession("keep-me");

        const next = await saveTaskToolConfig({ sessionRetentionDays: 90 }, path);
        const saved = SafeJSON.parse(readFileSync(path, "utf8"));

        expect(next).toEqual({ sessionRetentionDays: 90, gcOnRunStart: true });
        expect(saved).toEqual({ recentSession: "keep-me", sessionRetentionDays: 90 });
    });

    it("disables startup GC for invalid present settings without changing the saved bytes", () => {
        const path = new Storage("task").getConfigPath();

        for (const settings of [
            { sessionRetentionDays: "365", gcOnRunStart: true },
            { sessionRetentionDays: null },
            { sessionRetentionDays: -1 },
            { sessionRetentionDays: 365, gcOnRunStart: "false" },
            { gcOnRunStart: null },
        ]) {
            const saved = SafeJSON.stringify(settings);
            writeFileSync(path, saved);

            expect(loadTaskToolConfig(path).gcOnRunStart).toBe(false);
            expect(readFileSync(path, "utf8")).toBe(saved);
        }

        for (const settings of [{}, { recentSession: "keep-me" }, { sessionRetentionDays: 0.5 }]) {
            writeFileSync(path, SafeJSON.stringify(settings));
            expect(loadTaskToolConfig(path).gcOnRunStart).toBe(true);
        }

        writeFileSync(path, '{"sessionRetentionDays":365,"gcOnRunStart":true}');
        expect(loadTaskToolConfig(path)).toEqual({ sessionRetentionDays: 365, gcOnRunStart: true });
    });

    it("refuses to replace a config that does not parse, and turns the run-start GC off", async () => {
        const path = new Storage("task").getConfigPath();
        const torn = '{"recentSession": "keep-me", "sessionRetentionDays": 365, "gcOn';
        writeFileSync(path, torn);

        await expect(saveTaskToolConfig({ gcOnRunStart: false }, path)).rejects.toThrow(/left untouched/);
        expect(readFileSync(path, "utf8")).toBe(torn);
        expect(loadTaskToolConfig(path)).toEqual({ sessionRetentionDays: 30, gcOnRunStart: false });
    });
});

// The config test above leaves a torn config.json in the shared test home; setting the recent session needs a valid one.
function resetTaskConfig(): void {
    const path = new Storage("task").getConfigPath();

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}");
}

async function seedSessions(names: string[]): Promise<TaskSessionStore> {
    const store = new TaskSessionStore();
    await store.getSessionsDir();

    for (const name of names) {
        writeFileSync(jsonlPath(name), '{"type":"meta"}\n');
    }

    return store;
}

describe("TaskSessionStore.resolveNamedSession", () => {
    beforeEach(resetTaskConfig);

    it("takes the exact name, and a unique prefix with exact false", async () => {
        const store = await seedSessions(["zq1-admin-test", "zq1-poc-test"]);

        expect(await store.resolveNamedSession("zq1-admin-test")).toEqual({
            session: "zq1-admin-test",
            asked: "zq1-admin-test",
            exact: true,
        });
        expect(await store.resolveNamedSession("zq1-admin")).toEqual({
            session: "zq1-admin-test",
            asked: "zq1-admin",
            exact: false,
        });
    });

    it("refuses a name that only holds the letters in order, and lists the sessions", async () => {
        const store = await seedSessions(["zq2-admin-test"]);

        await expect(store.resolveNamedSession("zq2-adm-tst")).rejects.toThrow(
            /Session "zq2-adm-tst" not found\. Available:.*zq2-admin-test/
        );
    });

    it("refuses two candidates, lists at most five, and counts the rest", async () => {
        const store = await seedSessions(["zq3-a", "zq3-b", "zq3-c", "zq3-d", "zq3-e", "zq3-f", "zq3-g"]);

        await expect(store.resolveNamedSession("zq3")).rejects.toThrow(
            "7 sessions contain it and none is named exactly that: zq3-a, zq3-b, zq3-c, zq3-d, zq3-e (and 2 more)"
        );
    });

    it("takes only the exact name with exactOnly, and names the one session a prefix would have found", async () => {
        const store = await seedSessions(["zq4-lint"]);

        expect((await store.resolveNamedSession("zq4-lint", { exactOnly: true })).session).toBe("zq4-lint");
        await expect(store.resolveNamedSession("zq4-lin", { exactOnly: true })).rejects.toThrow(
            /takes the exact name, and "zq4-lint" is the only name that contains it/
        );
    });
});

describe("recordStartFailure", () => {
    beforeEach(resetTaskConfig);

    it("leaves a session that reads failed to start, with the reason first in its err.log", async () => {
        const result = await recordStartFailure({
            session: "sf-fresh",
            command: [],
            mode: "pipe",
            reason: "Command required\nafter --",
        });
        const store = new TaskSessionStore();
        const meta = await store.reconcileSessionState("sf-fresh");
        const paths = sessionFilePaths("sf-fresh");
        const records = await readJsonlFile(paths.jsonl);

        expect(result).toBe("recorded");
        expect(await store.listSessionNames()).toContain("sf-fresh");
        expect(formatSessionState(meta)).toBe("failed to start");
        expect(meta?.startFailure).toBe("Command required after --");
        expect(meta?.exitCode).toBe(1);
        expect(readFileSync(paths.stderr, "utf8").split("\n")[0]).toBe("Command required after --");
        expect(records.map((record) => record.type)).toEqual(["meta", "line", "exit"]);
        expect(records.find((record) => record.type === "line")).toMatchObject({ out: "stderr", seq: 1 });
        expect(records.at(-1)).toMatchObject({ type: "exit", code: 1 });
    });

    it("continues an ended session in append mode and keeps its lines", async () => {
        const store = new TaskSessionStore();
        await store.prepareSession({ name: "sf-ended", command: "echo old", mode: "pipe", cwd: "/tmp" });
        writeFileSync(
            jsonlPath("sf-ended"),
            [
                '{"type":"meta","session":"sf-ended","command":"echo old","mode":"pipe","cwd":"/tmp","startedAt":"2026-01-01T00:00:00.000Z"}',
                '{"type":"line","seq":3,"out":"stdout","ts":1,"text":"old line"}',
                '{"type":"exit","code":0,"durationMs":5,"ts":"2026-01-01T00:00:01.000Z"}',
                "",
            ].join("\n")
        );
        await store.markExited({ name: "sf-ended", exitCode: 0, durationMs: 5 });

        const result = await recordStartFailure({
            session: "sf-ended",
            command: [],
            mode: "pipe",
            reason: "no command",
        });
        const records = await readJsonlFile(jsonlPath("sf-ended"));
        const lines = records.filter((record) => record.type === "line");

        expect(result).toBe("recorded");
        expect(lines.map((line) => (line as { text: string }).text)).toEqual(["old line", "no command"]);
        expect(lines.map((line) => (line as { seq: number }).seq)).toEqual([3, 4]);
        expect(records.filter((record) => record.type === "exit")).toHaveLength(1);
        expect(records.at(-1)).toMatchObject({ type: "exit", code: 1 });
        expect(formatSessionState(await store.getSessionMeta("sf-ended"))).toBe("failed to start");
    });

    it("leaves a session that is still running alone, unless the run is known to be gone", async () => {
        const store = new TaskSessionStore();
        await store.prepareSession({ name: "sf-live", command: "sleep 99", mode: "pipe", cwd: "/tmp" });
        await store.updatePid("sf-live", process.pid);
        writeFileSync(jsonlPath("sf-live"), '{"type":"meta"}\n');

        expect(await recordStartFailure({ session: "sf-live", command: [], mode: "pipe", reason: "x" })).toBe(
            "session-running"
        );
        expect((await store.getSessionMeta("sf-live"))?.startFailure).toBeUndefined();
        expect(readFileSync(jsonlPath("sf-live"), "utf8")).toBe('{"type":"meta"}\n');

        expect(
            await recordStartFailure({
                session: "sf-live",
                command: [],
                mode: "pipe",
                reason: "x",
                overwriteRunning: true,
            })
        ).toBe("recorded");
        expect(formatSessionState(await store.getSessionMeta("sf-live"))).toBe("failed to start");
    });
});

describe("superviseDetachedRun", () => {
    beforeEach(resetTaskConfig);

    it("reports a worker that ended without an exit record as lost, without polling forever", async () => {
        const outcome = await superviseDetachedRun({
            session: "sv-none",
            workerExited: Promise.resolve(7),
            pollMs: 20,
        });

        expect(outcome).toEqual({ kind: "worker-lost", workerExitCode: 7 });
    });

    it("returns the exit record when the worker wrote it just before it ended", async () => {
        const session = "sv-late";
        const workerExited = (async () => {
            await Bun.sleep(100);
            writeFileSync(
                jsonlPath(session),
                `${SafeJSON.stringify({ type: "exit", code: 3, durationMs: 9, ts: new Date().toISOString() })}\n`
            );

            return 0;
        })();

        const outcome = await superviseDetachedRun({ session, workerExited, pollMs: 5000 });

        expect(outcome).toMatchObject({ kind: "exit", exit: { code: 3, durationMs: 9 } });
    });

    it("says whether the command had started and quotes the worker's last line", async () => {
        const store = new TaskSessionStore();
        await store.getSessionsDir();
        writeFileSync(workerLogPath("sv-log"), "first line\nerror: bunfig.toml is invalid\n\n");

        expect(await describeLostWorker({ session: "sv-log", workerExitCode: 1, commandStarted: false })).toBe(
            "the run worker exited with code 1 before the command started: error: bunfig.toml is invalid"
        );
        expect(await describeLostWorker({ session: "sv-nolog", workerExitCode: 9, commandStarted: true })).toBe(
            `the run worker exited with code 9 before it recorded the command's exit (worker output: ${workerLogPath("sv-nolog")})`
        );
    });
});
