import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { dayLogName } from "@genesiscz/utils/logger/day-logs";
import { identifyCrash } from "@genesiscz/utils/macos/crash-report";
import { shownArgs } from "./process-mark";
import { describeProcessMark, findProcessMark } from "./process-marks";

const REPO = join(import.meta.dir, "../../..");

function marksDir(lines: object[], day = "2026-12-26"): string {
    const dir = mkdtempSync(join(tmpdir(), "process-marks-"));
    const text = lines.map((line) => SafeJSON.stringify(line, { strict: true })).join("\n");
    writeFileSync(join(dir, dayLogName(day, "processes")), `${text}\n{"v":1,"pid":91885,"cut`);
    return dir;
}

const mark = { v: 1, pid: 91885, ppid: 1, main: "/checkout/src/metrics/index.ts", args: ["serve"], cwd: "/work" };

describe("process marks", () => {
    test("an argument's value stays hidden; command words, flag names and paths are shown", () => {
        expect(
            shownArgs(["meetings", "join", "extra", "--token", "hunter", "--key=abc", "-pX9", "./a.ts", "Hi you"])
        ).toEqual(["meetings", "join", "…", "--token", "…", "--key…", "-p…", "./a.ts", "…"]);
        expect(shownArgs(["https://user:pw@example.com/a", "/tmp/x"])).toEqual(["…", "/tmp/x"]);
    });

    test("the pid's line is the one inside the process's life, and a worker's last file wins", () => {
        const dir = marksDir([
            { ...mark, at: "2026-12-26T01:00:00.000Z", main: "/checkout/src/other/index.ts" },
            { ...mark, at: "2026-12-26T03:03:00.000Z", main: "/checkout/src/a.test.ts" },
            { ...mark, at: "2026-12-26T03:05:00.000Z", main: "/checkout/src/b.test.ts" },
            { ...mark, at: "2026-12-26T03:06:00.000Z", pid: 918850 },
            { ...mark, at: "2026-12-26T04:00:00.000Z", main: "/checkout/src/later/index.ts" },
        ]);
        const life = { from: new Date("2026-12-26T03:02:59.500Z"), to: new Date("2026-12-26T03:14:00.000Z") };
        expect(findProcessMark({ pid: 91885, ...life, dir })?.main).toBe("/checkout/src/b.test.ts");
        expect(findProcessMark({ pid: 7, ...life, dir })).toBeNull();
    });

    test("a crash report names the signal, the function, the script and the session", () => {
        const ips = join(mkdtempSync(join(tmpdir(), "ips-")), "bun-2026-12-26-041358.ips");
        const body = {
            pid: 91885,
            procName: "bun",
            procLaunch: "2026-12-26 04:02:58.1365 +0100",
            captureTime: "2026-12-26 04:13:58.4321 +0100",
            parentProc: "launchd",
            exception: { signal: "SIGBUS", subtype: "KERN_MEMORY_ERROR at 0x1" },
            faultingThread: 1,
            threads: [
                { frames: [{ symbol: "main" }] },
                {
                    frames: [
                        { symbol: "__pthread_kill" },
                        { imageIndex: 3 },
                        { symbol: "_sigtramp" },
                        { symbol: "walIndexReadHdr" },
                        { symbol: "walIndexReadHdr" },
                        { symbol: "sqlite3WalCheckpoint" },
                    ],
                },
            ],
        };
        writeFileSync(ips, `{"app_name":"bun"}\n${SafeJSON.stringify(body, { strict: true })}`);
        const dir = marksDir([
            {
                ...mark,
                at: "2026-12-26T03:02:58.300Z",
                store: "/scratch/home",
                session: "11111111-2222-4333-8444-555555555555",
            },
        ]);
        expect(identifyCrash(ips, { marksDir: dir }).summary).toBe(
            "SIGBUS in walIndexReadHdr < sqlite3WalCheckpoint after 660 s; ran src/metrics/index.ts serve in /work, " +
                "store /scratch/home, session 11111111"
        );
        expect(identifyCrash(ips, { marksDir: marksDir([]) }).summary).toEndWith(
            "pid 91885, started by launchd; it wrote no start line"
        );
        writeFileSync(ips, "not a report");
        expect(identifyCrash(ips).facts).toBeNull();
    });

    test.skipIf(process.platform !== "darwin")("a script started from the checkout leaves its line, once", () => {
        const home = mkdtempSync(join(tmpdir(), "mark-home-"));
        const script = join(home, "fixture.ts");
        writeFileSync(
            script,
            `import { markProcess } from "${join(import.meta.dir, "process-mark.ts")}"; markProcess(); console.log(process.pid);`
        );
        const child = Bun.spawnSync([process.execPath, script, "serve", "--token", "hunter"], {
            cwd: REPO,
            env: {
                ...process.env,
                HOME: home,
                GENESIS_TOOLS_HOME: "/scratch/store",
                CODEX_THREAD_ID: "",
                GROK_SESSION_ID: "",
            },
        });
        const day = formatLocalDate(new Date());
        const lines = readFileSync(join(home, ".genesis-tools/logs", dayLogName(day, "processes")), "utf8")
            .trim()
            .split("\n");
        expect(lines).toHaveLength(1);
        const written = SafeJSON.parse(lines[0] ?? "", { strict: true });
        expect(written).toMatchObject({
            pid: Number(child.stdout.toString()),
            args: ["serve", "--token", "…"],
            store: "/scratch/store",
        });
        expect(describeProcessMark(written)).toContain(`fixture.ts serve --token … in ${REPO}`);
    });
});
