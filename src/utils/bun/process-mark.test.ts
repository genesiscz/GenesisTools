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

/** Each line goes into the file of its local day, as the writer files it, so the tests hold in any time zone. */
function marksDir<T extends { at: string }>(lines: T[]): string {
    const dir = mkdtempSync(join(tmpdir(), "process-marks-"));
    const byDay = new Map<string, string[]>();

    for (const line of lines) {
        const day = formatLocalDate(new Date(line.at));
        byDay.set(day, [...(byDay.get(day) ?? []), SafeJSON.stringify(line, { strict: true })]);
    }

    for (const [day, texts] of byDay) {
        writeFileSync(join(dir, dayLogName(day, "processes")), `${texts.join("\n")}\n{"v":1,"pid":91885,"cut`);
    }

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

    test("a file suffix does not show a URL, a login or the value of a flag or a secret's name", () => {
        expect(shownArgs(["--url", "https://user:pw@example.com/a.json"])).toEqual(["--url", "…"]);
        expect(shownArgs(["https://example.com/a.json?key=1", "user:pw@host/a.json"])).toEqual(["…", "…"]);
        expect(shownArgs(["--password", "secret.json", "--api-key", "/a/b"])).toEqual([
            "--password",
            "…",
            "--api-key",
            "…",
        ]);
        expect(shownArgs(["set", "token", "abc.json"])).toEqual(["set", "token", "…"]);
        expect(shownArgs(["-p", "hunter.md"])).toEqual(["-p", "…"]);
        expect(shownArgs(["run", "x.test.ts", "--config", "conf/a.json"])).toEqual([
            "run",
            "x.test.ts",
            "--config",
            "conf/a.json",
        ]);
    });

    test("the recording of a voice stands in no line, although it is a path", () => {
        const args = ["studio", "voice", "learn", "/Users/alice/talk.wav", "--name", "Alice", "--written-consent"];
        expect(shownArgs(args)).toEqual(["studio", "voice", "…", "…", "--name", "…", "--written-consent"]);
        expect(shownArgs(["studio", "voice", "learn", "--name=Alice"]).at(-1)).toBe("--name…");
        expect(shownArgs(["voice", "learn", "--name", "-Alice", "--way"]).slice(2)).toEqual(["--name", "…", "--way"]);
    });

    test("Windows drive and share paths are paths", () => {
        const paths = ["C:\\work\\data", "\\\\server\\share\\data", ".\\work"];
        expect(shownArgs(paths)).toEqual(paths);
    });

    test("a day between the start and the crash is read too", () => {
        const dir = marksDir([{ ...mark, at: "2026-12-26T12:00:00.000Z" }]);
        const life = { from: new Date("2026-12-25T12:00:00.000Z"), to: new Date("2026-12-27T12:00:00.000Z") };
        expect(findProcessMark({ pid: 91885, ...life, dir })?.main).toBe(mark.main);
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
            [
                `import { markProcess } from "${join(import.meta.dir, "process-mark.ts")}";`,
                `import { findProcessMark } from "${join(import.meta.dir, "process-marks.ts")}";`,
                "markProcess();",
                // No `dir`: the reader must look where the writer wrote, not in the logs of GENESIS_TOOLS_HOME.
                "const life = { from: new Date(Date.now() - 60_000), to: new Date() };",
                "console.log(process.pid, findProcessMark({ pid: process.pid, ...life })?.pid);",
            ].join("\n")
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
        const [pid, found] = child.stdout.toString().trim().split(" ").map(Number);
        expect(found).toBe(pid);
        expect(written).toMatchObject({
            pid,
            args: ["serve", "--token", "…"],
            store: "/scratch/store",
        });
        expect(describeProcessMark(written)).toContain(`fixture.ts serve --token … in ${REPO}`);
    });
});
