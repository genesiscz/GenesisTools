import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
    constants,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { skip } from "@genesiscz/utils/test/skip";
import * as captureModule from "./capture";
import * as kernel from "./libproc-table";
import * as linux from "./linux-proc";
import {
    type LinuxProcess,
    listProcProcesses,
    parseNulList,
    parseProcNetTcp,
    parseProcStat,
    parseProcUid,
    readProcEnviron,
    readProcExe,
    socketInodeOwners,
    TCP_LISTEN,
    ttyName,
} from "./linux-proc";
import * as os from "./os";
import { countOpenFiles, executableInode, listOpenFiles } from "./process-files";
import {
    ancestry,
    childPids,
    descendantPids,
    findProcesses,
    formatLstart,
    listProcesses,
    listProcessesWithUsage,
    listProcessRows,
    parseFallbackPsTable,
    parsePasswd,
    processesOnTty,
    readCpuPercents,
    readExecutablePath,
    readListedName,
    readProcess,
    readProcessEnvironment,
    readProcessEnvKeys,
    readProcessesWithUsage,
    readProcessRows,
    readProcessUsages,
    signalProcessTree,
    userName,
} from "./processes";
import { batchPsInfo, listPsTable, PS_COLUMNS_SPEC, parsePsLine } from "./ps";
import {
    canReadSockets,
    listEstablishedTcp,
    listeningPidsOnPort,
    listListeningTcp,
    listSockets,
    parseLsofSockets,
    scanSockets,
} from "./sockets";
import * as cim from "./windows-cim";
import { parseCimDate, parseCimProcessJson, parseNetstatTcp } from "./windows-cim";

const PROCESS_TOOLS = /(^|\/)(ps|lsof|pgrep)$/;

/**
 * The programs `run` starts. Every `node:child_process` entry point funnels into `Bun.spawn` or `Bun.spawnSync` on
 * Bun, so the two spies see every spawn but `Bun.$`. The calls are copied BEFORE the restore: `mockRestore()` clears
 * `mock.calls`, so reading them afterwards always finds none.
 */
function spawnedPrograms(run: () => void): string[] {
    return spawnedCommands(run).map((argv) => argv[0] ?? "undefined");
}

/**
 * Waits until a Linux child has run its exec. The spawn forks first, and until the exec the child shows this runner's
 * executable and name in `/proc`, so a test that reads either would describe the runner. CI failed once on each of two
 * such tests. No wait elsewhere: macOS starts children with posix_spawn, which has no such window.
 */
async function waitForExec(pid: number): Promise<void> {
    if (process.platform !== "linux") {
        return;
    }

    const runner = linux.readProcExe(process.pid);
    const deadline = Date.now() + 5_000;

    while (linux.readProcExe(pid) === runner && Date.now() < deadline) {
        await Bun.sleep(10);
    }

    expect(linux.readProcExe(pid)).not.toBe(runner);
}

/**
 * A program that keeps running under any file name. Ubuntu 26.04's coreutils (uutils) is one multi-call binary that
 * picks its utility from argv[0], so a copy of `/bin/sleep`, or a link to it, under another name exits at once and
 * leaves a zombie with no executable to read. Linux runs `/bin/sh` waiting for a line on a pipe that never gets one;
 * macOS runs bun, since a copied system binary is refused there.
 */
const idleProgram =
    process.platform === "darwin"
        ? { source: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"] }
        : { source: "/bin/sh", args: ["-c", "read line"] };

function spawnIdle(exe: string): Bun.Subprocess<"pipe", "ignore", "ignore"> {
    return Bun.spawn([exe, ...idleProgram.args], {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
        env: process.env,
    });
}

/** Like {@link spawnedPrograms}, with each program's arguments. */
function spawnedCommands(run: () => void): string[][] {
    const spawn = spyOn(Bun, "spawn");
    const spawnSync = spyOn(Bun, "spawnSync");
    let calls: unknown[][] = [];

    try {
        run();
    } finally {
        calls = [...spawn.mock.calls, ...spawnSync.mock.calls];
        spawn.mockRestore();
        spawnSync.mockRestore();
    }

    return calls.map(([first]) =>
        (Array.isArray(first) ? first : ((first as { cmd?: string[] }).cmd ?? [])).map(String)
    );
}

describe("the check of our own row", () => {
    test("holds when the parent ends while the row is read, and fails for a row of a wrong layout", () => {
        expect(kernel.isOurs({ ppid: 400, uid: 501 }, [400, 1], 501)).toBe(true);
        expect(kernel.isOurs({ ppid: 7, uid: 501 }, [400, 1], 501)).toBe(false);
        expect(kernel.isOurs({ ppid: 400, uid: 0 }, [400, 400], 501)).toBe(false);
    });
});

describe("bounded process hydration", () => {
    test("Linux reads each requested owner once and omits a vanished owner", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
        const table = spyOn(linux, "listProcProcesses").mockImplementation(() => {
            throw new Error("must not enumerate unrelated processes");
        });
        const read = spyOn(linux, "readProcProcess").mockImplementation((pid) => {
            if (pid !== 42) {
                return null;
            }

            return {
                pid,
                ppid: 1,
                pgid: 42,
                uid: 1000,
                comm: "node",
                argv: ["node", "server.js"],
                state: "S",
                tty: null,
                startMs: 1000,
                cpuTimeMs: 50,
                rssBytes: 4096,
                threads: 2,
            };
        });
        try {
            const rows = readProcessesWithUsage([42, 42, 43, -1, Number.NaN]);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                pid: 42,
                command: "node server.js",
                usage: { pid: 42, cpuTimeMs: 50, rssBytes: 4096, threads: 2, running: false },
            });
            expect(read.mock.calls.map(([pid]) => pid)).toEqual([42, 43]);
            expect(table).not.toHaveBeenCalled();
            read.mockClear();
            expect(readProcessesWithUsage([])).toEqual([]);
            expect(read).not.toHaveBeenCalled();
        } finally {
            platform.mockRestore();
            table.mockRestore();
            read.mockRestore();
        }
    });

    test("macOS reads only the distinct owner's row, command and usage", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("darwin");
        const available = spyOn(os, "darwinKernel").mockReturnValue(true);
        const table = spyOn(kernel, "listProcessTable").mockImplementation(() => {
            throw new Error("must not enumerate unrelated processes");
        });
        const row = spyOn(kernel, "readProcessRow").mockImplementation((pid) => {
            if (pid !== 42) {
                return null;
            }

            return {
                pid,
                ppid: 1,
                pgid: 42,
                uid: 1000,
                comm: "node",
                state: "S",
                tty: null,
                startMs: 1000,
                zombie: false,
            };
        });
        const command = spyOn(kernel, "readPsCommand").mockReturnValue("node server.js");
        const usage = spyOn(kernel, "readProcessUsage").mockReturnValue({
            cpuTimeMs: 50,
            rssBytes: 4096,
            threads: 2,
            running: false,
        });
        try {
            const rows = readProcessesWithUsage([42, 42, 43]);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ pid: 42, command: "node server.js", usage: { rssBytes: 4096 } });
            expect(row.mock.calls.map(([pid]) => pid)).toEqual([42, 43]);
            expect(command.mock.calls.map(([pid]) => pid)).toEqual([42]);
            expect(usage.mock.calls.map(([pid]) => pid)).toEqual([42]);
            expect(table).not.toHaveBeenCalled();
        } finally {
            platform.mockRestore();
            available.mockRestore();
            table.mockRestore();
            row.mockRestore();
            command.mockRestore();
            usage.mockRestore();
        }
    });

    test("Windows shares one CIM query and does none for an empty request", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
        const capture = spyOn(captureModule, "captureSync").mockReturnValue({
            stdout: '[{"ProcessId":42,"Name":"node.exe","WorkingSetSize":4096},{"ProcessId":99,"Name":"unrelated.exe"}]',
            stderr: "",
            status: 0,
        });
        try {
            expect(readProcessesWithUsage([])).toEqual([]);
            expect(capture).not.toHaveBeenCalled();
            const rows = readProcessesWithUsage([42, 42, 43]);
            expect(rows.map((row) => row.pid)).toEqual([42]);
            expect(rows[0].usage?.rssBytes).toBe(4096);
            expect(capture).toHaveBeenCalledTimes(1);
            expect(capture.mock.calls[0][0]).toBe("powershell");
        } finally {
            platform.mockRestore();
            capture.mockRestore();
        }
    });
});

describe("review round 5", () => {
    const linuxProcess = (pid: number) => ({
        pid,
        ppid: 1,
        pgid: pid,
        uid: 1000,
        comm: "node",
        argv: ["node", "server.js"],
        state: "R",
        tty: null,
        startMs: 1000,
        cpuTimeMs: 50,
        rssBytes: 4096,
        threads: 2,
    });

    test("Linux lists every process with its usage from one /proc read per process", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
        const table = spyOn(linux, "listProcProcesses").mockReturnValue([linuxProcess(42), linuxProcess(43)]);
        const again = spyOn(linux, "readProcProcess").mockImplementation(() => {
            throw new Error("the table already read this process");
        });

        try {
            const rows = listProcessesWithUsage({ otherUsers: true });
            expect(rows.map((row) => row.usage)).toEqual([
                { pid: 42, rssBytes: 4096, cpuTimeMs: 50, threads: 2, running: true },
                { pid: 43, rssBytes: 4096, cpuTimeMs: 50, threads: 2, running: true },
            ]);
            expect(rows[0]?.command).toBe("node server.js");
            expect(table).toHaveBeenCalledTimes(1);
            expect(again).not.toHaveBeenCalled();
        } finally {
            platform.mockRestore();
            table.mockRestore();
            again.mockRestore();
        }
    });

    test("Windows matches an image name without regard to case, as tasklist's lowercased answers did", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
        const capture = spyOn(captureModule, "captureSync").mockReturnValue({
            stdout: '[{"ProcessId":42,"ParentProcessId":4,"Name":"Opera.exe"},{"ProcessId":43,"ParentProcessId":4,"Name":"notepad.exe"}]',
            stderr: "",
            status: 0,
        });

        try {
            const matched = (name: string) => findProcesses({ name, includeAncestors: true }).map((entry) => entry.pid);
            expect(matched("opera.exe")).toEqual([42]);
            expect(matched("OPERA.EXE")).toEqual([42]);
            expect(matched("opera")).toEqual([]);
        } finally {
            platform.mockRestore();
            capture.mockRestore();
        }
    });

    test("every ps fallback carries a deadline, so a blocked ps cannot stall its caller for good", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("darwin");
        const kernelOff = spyOn(os, "darwinKernel").mockReturnValue(false);
        const capture = spyOn(captureModule, "captureSync").mockReturnValue({ stdout: "", stderr: "", status: 0 });

        try {
            listProcesses();
            readExecutablePath(42);
            listProcessesWithUsage({ otherUsers: true });
            readProcessesWithUsage([42]);

            const psCalls = capture.mock.calls.filter(([command]) => command === "ps");
            expect(psCalls.length).toBeGreaterThan(1);
            expect(psCalls.filter(([, , options]) => options?.timeoutMs === undefined)).toEqual([]);
        } finally {
            platform.mockRestore();
            kernelOff.mockRestore();
            capture.mockRestore();
        }
    });
});

describe("linux /proc parsers", () => {
    test("stat keeps a comm with spaces and parentheses, and reads fields after the last parenthesis", () => {
        const stat = parseProcStat(
            "1234 (my (weird) proc) S 1 1234 1234 34816 1234 4194304 100 0 0 0 250 75 0 0 20 0 3 0 98765 123456789 2560 1"
        );
        expect(stat).toMatchObject({ pid: 1234, comm: "my (weird) proc", state: "S", ppid: 1, ttyNr: 34816 });
        expect(stat).toMatchObject({ utimeTicks: 250, stimeTicks: 75, threads: 3, startTicks: 98765, rssPages: 2560 });
        expect(parseProcStat("no parenthesis")).toBeNull();
    });

    test("terminal numbers print as ps prints them", () => {
        expect(ttyName(34816)).toBe("pts/0");
        expect(ttyName((137 << 8) | 4)).toBe("pts/260");
        expect(ttyName(1025)).toBe("tty1");
        expect(ttyName(0)).toBeNull();
    });

    test("net/tcp rows decode IPv4, IPv6 and IPv4-mapped addresses", () => {
        const v4 = parseProcNetTcp(
            "  sl  local_address rem_address   st\n   0: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 33333 1"
        );
        expect(v4).toEqual([
            {
                localAddress: "127.0.0.1",
                localPort: 3306,
                remoteAddress: "0.0.0.0",
                remotePort: 0,
                state: TCP_LISTEN,
                inode: 33333,
            },
        ]);
        const v6 = parseProcNetTcp(
            "header\n   0: 00000000000000000000000001000000:0016 00000000000000000000000000000000:0000 0A 0:0 0:0 0 0 0 12345 1\n" +
                "   1: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 01 0:0 0:0 0 0 0 22222 1"
        );
        expect(v6.map((row) => `${row.localAddress}:${row.localPort}`)).toEqual(["::1:22", "::ffff:127.0.0.1:8080"]);
    });

    test("status uid and NUL lists", () => {
        expect(parseProcUid("Name:\tbash\nUid:\t1000\t1000\t1000\t1000\n")).toBe(1000);
        expect(parseProcUid("Uid:\t1000\t2000\t3000\t4000\n")).toBe(2000);
        expect(parseProcUid("Uid:\t1000\n")).toBeNull();
        expect(parseNulList("bun\0run\0x.ts\0")).toEqual(["bun", "run", "x.ts"]);
        expect(parseNulList("")).toEqual([]);
    });

    describe("a fixture /proc tree", () => {
        let root: string;
        const fixtureStatus = "Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t4000 kB\n";

        beforeAll(() => {
            root = mkdtempSync(join(tmpdir(), "proc-fixture-"));
            writeFileSync(join(root, "stat"), "cpu 1 2 3\nbtime 1700000000\n");
            const pid = join(root, "42");
            mkdirSync(join(pid, "fd"), { recursive: true });
            writeFileSync(join(pid, "stat"), "42 (node) S 7 42 42 34817 42 0 0 0 0 0 100 50 0 0 20 0 9 0 500 0 1000 1");
            writeFileSync(join(pid, "status"), fixtureStatus);
            writeFileSync(join(pid, "cmdline"), `${["node", "server.js", "--port", "3000"].join("\0")}\0`);
            writeFileSync(join(pid, "environ"), "HOME=/home/alice\0LANG=C\0");
            symlinkSync("/usr/bin/node", join(pid, "exe"));
            symlinkSync("socket:[777]", join(pid, "fd", "3"));
            symlinkSync("/dev/null", join(pid, "fd", "0"));
            symlinkSync("socket:[777]", join(pid, "fd", "4"));
            mkdirSync(join(root, "43", "fd"), { recursive: true });
            symlinkSync("socket:[777]", join(root, "43", "fd", "3"));
        });

        test("a cmdline that cannot be read is flagged, not turned into an empty command line", () => {
            const bad = join(root, "44");
            mkdirSync(join(bad, "cmdline"), { recursive: true });
            writeFileSync(join(bad, "stat"), "44 (node) S 7 44 44 0 44 0 0 0 0 0 1 1 0 0 20 0 1 0 500 0 0 1");
            writeFileSync(join(bad, "status"), fixtureStatus);

            try {
                const rows = listProcProcesses(root);
                expect(rows.find((row) => row.pid === 44)).toMatchObject({ argv: [], argvUnreadable: true });
                expect(rows.find((row) => row.pid === 42)?.argvUnreadable).toBeUndefined();
                // Asked for none, a missing command line is not a failed read.
                expect(listProcProcesses(root, { argv: false }).find((row) => row.pid === 44)?.argvUnreadable).toBe(
                    undefined
                );
            } finally {
                rmSync(bad, { recursive: true, force: true });
            }
        });

        test("a table without command lines never opens a cmdline file", () => {
            const reads = spyOn(fs, "readFileSync");
            let withArgv: string[] = [];
            let without: string[] = [];
            let rows: ReturnType<typeof listProcProcesses> = [];

            try {
                listProcProcesses(root);
                withArgv = reads.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith("/cmdline"));
                reads.mockClear();
                rows = listProcProcesses(root, { argv: false });
                without = reads.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith("/cmdline"));
            } finally {
                reads.mockRestore();
            }

            expect(withArgv).toHaveLength(1);
            expect(without).toEqual([]);
            // The rest of the row is the same: usage and identity do not depend on the command line.
            expect(rows[0]).toMatchObject({ pid: 42, ppid: 7, comm: "node", argv: [], rssBytes: 1000 * 4096 });
        });

        test("reads a process, its environment, executable and socket inodes", () => {
            expect(listProcProcesses(root)).toEqual([
                {
                    pid: 42,
                    ppid: 7,
                    pgid: 42,
                    uid: 1000,
                    comm: "node",
                    argv: ["node", "server.js", "--port", "3000"],
                    state: "S",
                    tty: "pts/1",
                    startMs: 1700000000 * 1000 + 5000,
                    cpuTimeMs: 1500,
                    rssBytes: 1000 * 4096,
                    threads: 9,
                },
            ]);
            expect(readProcEnviron(42, root)).toEqual(["HOME=/home/alice", "LANG=C"]);
            expect(readProcExe(42, root)).toBe("/usr/bin/node");
            expect(socketInodeOwners(root)).toEqual(new Map([[777, new Set([42, 43])]]));
            expect(readProcEnviron(43, root)).toBeNull();
        });

        test("resident bytes use VmRSS on 16 KiB and 64 KiB page hosts", () => {
            const status = join(root, "42", "status");
            try {
                // stat still reports 1000 resident pages; status already expresses their size in kB.
                for (const pageKiB of [16, 64]) {
                    writeFileSync(status, `Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t${1000 * pageKiB} kB\n`);
                    expect(linux.readProcProcess(42, root)?.rssBytes).toBe(1000 * pageKiB * 1024);
                }

                writeFileSync(status, "Name:\tkworker\nUid:\t0\t0\t0\t0\n");
                expect(linux.readProcProcess(42, root)?.rssBytes).toBe(0);
            } finally {
                writeFileSync(status, fixtureStatus);
            }
        });

        test("every holder of a shared socket is emitted once", () => {
            const owners = socketInodeOwners(root);
            const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
            const ownerRead = spyOn(linux, "socketInodeOwners").mockReturnValue(owners);
            const rows = spyOn(linux, "scanProcNet").mockReturnValue([
                {
                    inode: 777,
                    localAddress: "127.0.0.1",
                    localPort: 3000,
                    remoteAddress: "0.0.0.0",
                    remotePort: 0,
                    state: TCP_LISTEN,
                },
            ]);
            try {
                expect(listListeningTcp().map((row) => [row.pid, row.port])).toEqual([
                    [42, 3000],
                    [43, 3000],
                ]);
                expect(listeningPidsOnPort(3000)).toEqual([42, 43]);
            } finally {
                platform.mockRestore();
                ownerRead.mockRestore();
                rows.mockRestore();
            }
        });

        test("a failed proc read is unknown; absent IPv6 is allowed, unreadable IPv6 is not", () => {
            expect(linux.scanProcNet("tcp", root)).toBeNull();
            mkdirSync(join(root, "net"));
            writeFileSync(join(root, "net", "tcp"), "header\n");
            expect(linux.scanProcNet("tcp", root)).toEqual([]);
            mkdirSync(join(root, "net", "tcp6"));
            expect(linux.scanProcNet("tcp", root)).toBeNull();
        });
    });
});

describe("windows CIM and netstat parsers", () => {
    test("one object and an array, both date encodings, a missing command line", () => {
        const single = parseCimProcessJson(
            '{"ProcessId":4242,"ParentProcessId":4,"Name":"chrome.exe","CommandLine":"\\"C:\\\\chrome.exe\\" --flag","ExecutablePath":"C:\\\\chrome.exe","CreationDate":"/Date(1700000000000)/","WorkingSetSize":"104857600","KernelModeTime":"20000000","UserModeTime":"30000000","ThreadCount":40,"HandleCount":900}'
        );
        expect(single).toEqual([
            {
                pid: 4242,
                ppid: 4,
                name: "chrome.exe",
                command: '"C:\\chrome.exe" --flag',
                executable: "C:\\chrome.exe",
                startMs: 1700000000000,
                rssBytes: 104857600,
                cpuTimeMs: 5000,
                threads: 40,
                handles: 900,
            },
        ]);
        const many = parseCimProcessJson(
            '[{"ProcessId":0,"Name":"System Idle Process"},{"ProcessId":8,"CommandLine":null}]'
        );
        expect(many.map((p) => [p.pid, p.command])).toEqual([
            [0, null],
            [8, null],
        ]);
        expect(parseCimDate("2026-10-14T01:00:00.000+02:00")).toBe(Date.parse("2026-10-13T23:00:00Z"));
        expect(parseCimProcessJson("not json")).toEqual([]);
    });

    test("netstat rows for IPv4 and bracketed IPv6", () => {
        const rows = parseNetstatTcp(
            "Active Connections\n\n  Proto  Local Address  Foreign Address  State  PID\n" +
                "  TCP    0.0.0.0:135    0.0.0.0:0    LISTENING    1012\n" +
                "  TCP    [::]:445       [::]:0       LISTENING    4\n" +
                "  TCP    127.0.0.1:5000 127.0.0.1:62000 ESTABLISHED 4242\n" +
                "  UDP    0.0.0.0:53     *:*                         2000\n"
        );
        expect(rows[3]).toEqual({
            protocol: "UDP",
            localAddress: "0.0.0.0",
            localPort: 53,
            remoteAddress: "",
            remotePort: 0,
            state: "",
            pid: 2000,
        });
        expect(rows.map((r) => [r.protocol, r.localAddress, r.localPort, r.state, r.pid])).toEqual([
            ["TCP", "0.0.0.0", 135, "LISTENING", 1012],
            ["TCP", "::", 445, "LISTENING", 4],
            ["TCP", "127.0.0.1", 5000, "ESTABLISHED", 4242],
            ["UDP", "0.0.0.0", 53, "", 2000],
        ]);
    });
});

describe("socket scan availability", () => {
    test("Windows failures and timeouts stay unknown, while a successful empty scan is empty", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
        const capture = spyOn(captureModule, "captureSync");
        try {
            for (const result of [
                { stdout: "", stderr: "failed", status: 1 },
                { stdout: "", stderr: "", status: null, timedOut: true as const },
            ]) {
                capture.mockReturnValue(result);
                expect(scanSockets()).toBeNull();
            }
            capture.mockReturnValue({ stdout: "", stderr: "", status: 0 });
            expect(scanSockets()).toEqual([]);
            expect(capture).toHaveBeenCalledTimes(3);
        } finally {
            platform.mockRestore();
            capture.mockRestore();
        }
    });

    test("a failed Linux table read stays unknown", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
        const read = spyOn(linux, "scanProcNet").mockReturnValue(null);
        try {
            expect(scanSockets({ protocol: "TCP" })).toBeNull();
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            platform.mockRestore();
            read.mockRestore();
        }
    });

    test("lsof is bounded and distinguishes failure from no matches", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("other");
        const capture = spyOn(captureModule, "captureSync");
        try {
            capture.mockReturnValue({ stdout: "", stderr: "", status: null, timedOut: true });
            expect(scanSockets()).toBeNull();
            expect(capture).toHaveBeenLastCalledWith("lsof", ["-nP", "-i"], { timeoutMs: 10_000 });
            capture.mockReturnValue({ stdout: "", stderr: "permission denied", status: 1 });
            expect(scanSockets()).toBeNull();
            capture.mockReturnValue({ stdout: "", stderr: "", status: 1 });
            expect(scanSockets()).toEqual([]);
        } finally {
            platform.mockRestore();
            capture.mockRestore();
        }
    });
});

describe("the ps and lsof fallbacks", () => {
    test("a ps table with a spaced command name and no terminal", () => {
        const [entry] = parseFallbackPsTable(
            "  4242     1  4242   501 ??       S    Tue Oct 13 15:32:57 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n"
        );
        expect(entry).toMatchObject({ pid: 4242, ppid: 1, pgid: 4242, uid: 501, name: "Google Chrome", tty: null });
        expect(entry).toMatchObject({ zombie: false, state: "S" });
        expect(entry.startMs).toBe(Date.parse("Tue Oct 13 15:32:57 2026"));
    });

    test("lsof listening and established rows", () => {
        const rows = parseLsofSockets(
            "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n" +
                "node 4242 alice 20u IPv4 0x1 0t0 TCP 127.0.0.1:3000 (LISTEN)\n" +
                "node 4242 alice 21u IPv6 0x2 0t0 TCP [::1]:51000->[::1]:3000 (ESTABLISHED)\n" +
                "mDNSResp 77 alice 8u IPv4 0x3 0t0 UDP *:5353\n"
        );
        const tcp = { pid: 4242, protocol: "TCP" as const };
        expect(rows).toEqual([
            {
                ...tcp,
                family: "IPv4",
                address: "127.0.0.1",
                port: 3000,
                remoteAddress: "",
                remotePort: 0,
                state: "LISTEN",
            },
            {
                ...tcp,
                family: "IPv6",
                address: "[::1]",
                port: 51000,
                remoteAddress: "[::1]",
                remotePort: 3000,
                state: "ESTABLISHED",
            },
            {
                pid: 77,
                protocol: "UDP",
                family: "IPv4",
                address: "*",
                port: 5353,
                remoteAddress: "",
                remotePort: 0,
                state: null,
            },
        ]);
    });

    test("passwd names and ps start times", () => {
        expect(parsePasswd("root:x:0:0::/root:/bin/sh\nalice:x:1000:1000::/home/alice:/bin/zsh\n# comment\n")).toEqual(
            new Map([
                [0, "root"],
                [1000, "alice"],
            ])
        );
        expect(formatLstart(Date.UTC(2026, 9, 6, 23, 40, 5), "Europe/Prague")).toBe("Wed Oct  7 01:40:05 2026");
        expect(formatLstart(Date.UTC(2026, 0, 5, 9, 0, 0), "UTC")).toBe("Mon Jan  5 09:00:00 2026");
    });
});

describe.skipIf(process.platform === "win32")("the readers against this machine", () => {
    let server: ReturnType<typeof Bun.serve>;
    let client: Awaited<ReturnType<typeof Bun.connect>>;

    beforeAll(async () => {
        server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
        client = await Bun.connect({ hostname: "127.0.0.1", port: server.port as number, socket: { data() {} } });
    });

    afterAll(() => {
        client.end();
        server.stop(true);
    });

    test("never start ps, lsof or pgrep", () => {
        const programs = spawnedPrograms(() => {
            listProcesses();
            readProcess(process.pid);
            childPids(process.ppid);
            findProcesses({ name: "launchd", command: "bun" });
            readExecutablePath(process.pid);
            readProcessEnvironment(process.pid);
            readProcessUsages([process.pid]);
            countOpenFiles(process.pid);
            listListeningTcp();
            listEstablishedTcp();
            ancestry(process.pid, 3);
        });

        expect(programs.filter((program) => PROCESS_TOOLS.test(program))).toEqual([]);
    });

    test("this process: its parent, command line, executable, environment, usage and descriptors", () => {
        const me = readProcess(process.pid);
        expect(me?.ppid).toBe(process.ppid);
        // A live process: macOS cannot tell R from S at the process level, so it reads S; Linux may read R.
        expect(["R", "S"]).toContain(me?.state ?? "");
        expect(me?.pgid).toBeGreaterThan(0);
        expect(me?.command).toContain(process.argv0.split("/").pop() ?? "bun");
        expect(childPids(process.ppid)).toContain(process.pid);
        expect(ancestry(process.pid, 2).map((entry) => entry.pid)).toEqual([process.pid, process.ppid]);
        // The same file, compared by inode: bun has hard links (each gt-* launcher is one), and the kernel may name
        // the running image by any of them.
        expect(statSync(readExecutablePath(process.pid) ?? "").ino).toBe(statSync(process.execPath).ino);
        expect(readProcessEnvironment(process.pid)?.PATH).toBeDefined();
        const usage = readProcessUsages([process.pid]).get(process.pid);
        expect(usage?.rssBytes).toBeGreaterThan(0);
        expect(usage?.threads ?? 1).toBeGreaterThan(0);
        // This test is on a CPU while it reads itself.
        expect(usage?.running).toBe(true);
        expect(countOpenFiles(process.pid)).toBeGreaterThanOrEqual(3);
        // The system database's name, as `id -un` prints it: Bun's userInfo() reads $USER, which a container leaves unset.
        expect(userName(process.getuid?.() ?? -1)).toBe(
            Bun.spawnSync(["id", "-un"], { env: process.env }).stdout.toString().trim()
        );
        expect(userName(0)).toBe("root");
    });

    test.skipIf(process.platform === "win32")("this user's name comes from the system, not from $USER", () => {
        const fromSystem = Bun.spawnSync(["id", "-un"], { env: process.env }).stdout.toString().trim();
        const script = `import { userName } from "${join(import.meta.dir, "processes.ts")}"; process.stdout.write(String(userName(process.getuid())));`;
        const child = Bun.spawnSync([process.execPath, "-e", script], {
            env: { ...process.env, USER: "fixture-not-me", LOGNAME: "fixture-not-me" },
        });

        expect(fromSystem.length).toBeGreaterThan(0);
        expect(child.stdout.toString()).toBe(fromSystem);
    });

    test("the start time prints exactly as ps -o lstart= prints it", () => {
        const fromPs = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.ppid)], { env: process.env })
            .stdout.toString()
            .trim();
        const startMs = readProcess(process.ppid)?.startMs ?? 0;
        expect(formatLstart(startMs).replace(/\s+/g, " ")).toBe(fromPs.replace(/\s+/g, " "));
        expect(formatLstart(startMs).length).toBe(fromPs.length);
    });

    test("open files: the working directory, the executable, and a server socket", () => {
        const files = listOpenFiles(process.pid) ?? [];
        expect(files.find((file) => file.fd === "cwd")?.name).toBe(realpathSync(process.cwd()));
        expect(files.some((file) => file.fd === "txt")).toBe(true);
        expect(files.some((file) => file.name.includes(`:${server.port} (LISTEN)`))).toBe(true);
    });

    // The move is the point, so the file the process started from must leave its path. On macOS that is a new
    // executable renamed at once, which crashed syspolicyd five times on 2026-10-14 and froze the Mac, so there it
    // runs only on request (RUN_LIVE=1). Linux has no syspolicyd and runs it every time.
    test.skipIf(process.platform === "darwin" && skip.live)(
        "a moved executable keeps its inode, as lsof -d txt reports it",
        async () => {
            const dir = mkdtempSync(join(tmpdir(), "moved-exe-"));
            const exe = join(dir, "first-name");
            copyFileSync(idleProgram.source, exe, constants.COPYFILE_FICLONE);
            const child = spawnIdle(exe);

            try {
                await waitForExec(child.pid);
                const inode = statSync(exe).ino;
                renameSync(exe, join(dir, "moved-name"));
                expect(executableInode(child.pid)).toBe(inode);
            } finally {
                child.kill();
                await child.exited;
            }
        }
    );

    test("names: each of this user's processes is named as ps -o comm= named it, without the kernel's cut", () => {
        const fromPs = new Map<number, string>();

        for (const line of Bun.spawnSync(["ps", "-axo", "pid=,comm="], { env: process.env })
            .stdout.toString()
            .split("\n")) {
            const match = line.match(/^\s*(\d+)\s(.*)$/);

            if (match) {
                fromPs.set(Number(match[1]), match[2].trim());
            }
        }

        const own = process.geteuid?.() ?? -1;
        const rows = listProcessesWithUsage({ commands: false, names: true }).filter(
            (row) => row.uid === own && !row.zombie && fromPs.has(row.pid)
        );
        // macOS prints argv[0]; Linux prints the kernel name cut at 15 bytes, which the whole name starts with.
        const differ = rows.filter((row) =>
            process.platform === "darwin"
                ? row.listedName !== fromPs.get(row.pid)
                : !row.listedName?.startsWith(fromPs.get(row.pid) ?? "\0")
        );

        expect(rows.length).toBeGreaterThan(0);
        // A process may exec or end between the two reads; past that allowance, the failure names every row.
        const allowed = Math.max(2, Math.floor(rows.length * 0.02));
        expect(
            differ.length > allowed
                ? differ.map((row) => `${row.pid}: ${row.listedName} / ps ${fromPs.get(row.pid)}`)
                : []
        ).toEqual([]);
    });

    test.skipIf(process.platform !== "darwin")(
        "names: another user's process is named as ps -o comm= named it, by the batched ps that reads its usage",
        () => {
            const fromPs = new Map<number, string>();

            for (const line of Bun.spawnSync(["ps", "-axo", "pid=,comm="], { env: process.env })
                .stdout.toString()
                .split("\n")) {
                const match = line.match(/^\s*(\d+)\s(.*)$/);

                if (match) {
                    fromPs.set(Number(match[1]), match[2].trim());
                }
            }

            const own = process.geteuid?.() ?? -1;
            const rows = listProcessesWithUsage({ otherUsers: true, commands: false, names: true }).filter(
                (row) => row.uid !== own && !row.zombie && fromPs.has(row.pid)
            );
            // Only the setuid `ps` reads their argv[0]; the executable's path differs for about one row in twelve
            // (`login` is /usr/bin/login, a Core Audio driver host is its helper's file).
            const differ = rows.filter((row) => row.listedName !== fromPs.get(row.pid));

            expect(rows.length).toBeGreaterThan(0);
            const allowed = Math.max(2, Math.floor(rows.length * 0.02));
            expect(
                differ.length > allowed
                    ? differ.map((row) => `${row.pid}: ${row.listedName} / ps ${fromPs.get(row.pid)}`)
                    : []
            ).toEqual([]);
        }
    );

    test.skipIf(process.platform !== "darwin")(
        "cost: other users' rows come from one ps over their owners, and a pid list never goes to ps -p",
        () => {
            const own = process.geteuid?.() ?? -1;
            const others = listProcesses({ commands: false })
                .filter((entry) => entry.uid !== own && !entry.zombie)
                .slice(0, 3)
                .map((entry) => entry.pid);
            let calls: string[][] = [];
            const lists = (argv: string[]) => argv.some((arg, at) => argv[at - 1] === "-p" && arg.includes(","));

            // `ps -p a,b` cost 75 ms of CPU for 2 to 60 pids on macOS 26, the whole table 24 ms, one pid 1 ms.
            calls = spawnedCommands(() => {
                readProcessUsages(others, { otherUsers: true });
                readCpuPercents(others, { otherUsers: true });
            });
            expect(others.length).toBe(3);
            expect(calls.filter((argv) => argv[0] === "ps").length).toBe(2);
            expect(calls.filter((argv) => argv[0] === "ps" && lists(argv))).toEqual([]);

            // `-u` over the owners lists 323 processes for 11 ms (16 with `comm=`), `-A` all 1,250 for 24 ms.
            calls = spawnedCommands(() =>
                listProcessesWithUsage({ otherUsers: true, commands: false, names: true, cpuPercent: true })
            );
            const ps = calls.filter((argv) => argv[0] === "ps");
            expect(ps.length).toBe(1);
            expect(ps[0]).toContain("-u");
            expect(ps[0]?.join(" ")).toContain("comm=");

            // One of this user's processes that ended between the listing and its usage read (a `git` or `jq`, in 2
            // of 10 listings) is in no `ps` either, so it must not turn the call into the whole table.
            const realUsage = kernel.readProcessUsage;
            const ended = spyOn(kernel, "readProcessUsage").mockImplementation((pid) =>
                pid === process.pid ? null : realUsage(pid)
            );

            try {
                calls = spawnedCommands(() =>
                    listProcessesWithUsage({ otherUsers: true, commands: false, names: true })
                );
            } finally {
                ended.mockRestore();
            }

            expect(calls.filter((argv) => argv[0] === "ps").map((argv) => argv.includes("-u"))).toEqual([true]);

            // With command lines this user's processes are asked too, and `-u` over every user cost 65.5 ms where
            // `-A` cost 58.0 (medians of 9, alternating), so the whole table stays `-A`.
            calls = spawnedCommands(() => listProcessesWithUsage({ otherUsers: true }));
            const withCommands = calls.filter((argv) => argv[0] === "ps");
            expect(withCommands.length).toBe(1);
            expect(withCommands[0]).toContain("-A");
        }
    );

    test.skipIf(process.platform !== "darwin")(
        "cost: a ps -u that refuses a user falls back to the whole table, so other users keep their usage and names",
        () => {
            const real = captureModule.captureSync;
            const asked: string[][] = [];
            const capture = spyOn(captureModule, "captureSync").mockImplementation((command, args, options) => {
                asked.push([command, ...args]);
                return args.includes("-u")
                    ? { stdout: "", stderr: "ps: No user named 'someone'\n", status: 1 }
                    : real(command, args, options);
            });
            let rows: ReturnType<typeof listProcessesWithUsage> = [];

            try {
                rows = listProcessesWithUsage({ otherUsers: true, commands: false, names: true });
            } finally {
                capture.mockRestore();
            }

            const own = process.geteuid?.() ?? -1;
            const others = rows.filter((row) => row.uid !== own && !row.zombie);
            expect(asked.map((argv) => argv.find((arg) => arg === "-u" || arg === "-A"))).toEqual(["-u", "-A"]);
            expect(others.length).toBeGreaterThan(0);
            expect(others.filter((row) => row.usage === null).length).toBeLessThanOrEqual(2);
            expect(others.find((row) => row.pid === 1)?.listedName).toBe("/sbin/launchd");
        }
    );

    test("cpu: %cpu is what ps prints, recent usage on macOS and CPU time over the life on Linux", () => {
        const fromPs = new Map<number, number>();

        for (const line of Bun.spawnSync(["ps", "-axo", "pid=,pcpu="], { env: process.env })
            .stdout.toString()
            .split("\n")) {
            const [pid, pcpu] = line.trim().split(/\s+/);

            if (pid && pcpu) {
                fromPs.set(Number(pid), Number(pcpu));
            }
        }

        const own = process.geteuid?.() ?? -1;
        const now = Date.now();
        const rows = listProcessesWithUsage({ commands: false, cpuPercent: true }).filter(
            (row) =>
                row.uid === own &&
                !row.zombie &&
                fromPs.has(row.pid) &&
                // Linux `ps` divides by whole seconds of life, so a young process differs by design.
                row.startMs !== null &&
                now - row.startMs > 10_000
        );
        const percents = readCpuPercents(rows.map((row) => row.pid));
        // A busy process moves between the two reads; the rest must agree to ps's own rounding.
        const differ = rows.filter((row) => {
            const expected = fromPs.get(row.pid) ?? 0;
            return Math.abs((row.cpuPercent ?? -100) - expected) > Math.max(2, expected * 0.1);
        });

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.filter((row) => percents.get(row.pid) === undefined)).toEqual([]);
        const allowed = Math.max(2, Math.floor(rows.length * 0.02));
        expect(
            differ.length > allowed
                ? differ.map((row) => `${row.pid}: ${row.cpuPercent} / ps ${fromPs.get(row.pid)}`)
                : []
        ).toEqual([]);
    });

    test.skipIf(process.platform !== "darwin")(
        "cpu: a process idle at first and busy now shows busy, as ps -o %cpu= shows it",
        async () => {
            // The running bun, not a new executable: a fresh file per run is what crashed syspolicyd on 2026-10-14.
            const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => { for (;;) {} }, 1000)"], {
                stdout: "ignore",
                stderr: "ignore",
                env: process.env,
            });

            try {
                // One second idle, one busy: measured 2026-10-18, ps already shows 94-98% then against a 50%
                // lifetime average (ratio 1.92-1.95), the same margin the 3 s + 3 s window gave.
                await Bun.sleep(2_000);
                const ours = readCpuPercents([child.pid]).get(child.pid) ?? 0;
                const fromPs = Number(
                    Bun.spawnSync(["ps", "-o", "pcpu=", "-p", String(child.pid)], { env: process.env })
                        .stdout.toString()
                        .trim()
                );
                const startMs = readProcess(child.pid)?.startMs ?? Date.now();
                const usage = readProcessUsages([child.pid]).get(child.pid);
                const lifetime = (100 * (usage?.cpuTimeMs ?? 0)) / (Date.now() - startMs);

                // Half the life busy: the lifetime average is half of the share of a core the child got, recent usage
                // most of it. A ratio, because a loaded machine gives the child less than a whole core: beside a Swift
                // build it was 1.27 (2026-12-23). A reader of the lifetime average gives 1.
                expect(Math.abs(ours - fromPs)).toBeLessThan(15);
                expect(ours).toBeGreaterThan(lifetime * 1.1);
            } finally {
                child.kill();
                await child.exited;
            }
        },
        15_000
    );

    test.skipIf(process.platform !== "linux")(
        "a name the kernel did not cut stays as ps prints it, even started through a symlink",
        async () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-symlinked-exe-"));
            // A prefix of the target's name, as `python3` is of `python3.13`.
            const name = basename(realpathSync(idleProgram.source)).slice(0, 2);
            const link = join(dir, name);
            symlinkSync(idleProgram.source, link);
            const child = spawnIdle(link);

            try {
                await waitForExec(child.pid);
                const listed = listProcesses({ commands: false }).find((entry) => entry.pid === child.pid);
                // The kernel names it after the link, `ps` prints that, and the command line holds it.
                expect(listed?.name).toBe(name);
                expect(listed && readListedName(listed)).toBe(name);
            } finally {
                child.kill();
                await child.exited;
            }
        }
    );

    // Linux only: on macOS a running executable whose file is replaced is what crashed syspolicyd on 2026-10-14.
    test.skipIf(process.platform !== "linux")(
        "an executable replaced while it runs is named without the (deleted) that /proc adds",
        async () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-replaced-exe-"));
            const exe = join(dir, "runs-then-replaced");
            copyFileSync(idleProgram.source, exe);
            const child = spawnIdle(exe);

            try {
                await waitForExec(child.pid);
                // An upgrade renames the new file over the old one.
                writeFileSync(join(dir, "replacement"), "");
                renameSync(join(dir, "replacement"), exe);

                expect(readProcExe(child.pid)).toBe(`${exe} (deleted)`);
                expect(readExecutablePath(child.pid)).toBe(exe);
                const listed = listProcesses({ commands: false }).find((entry) => entry.pid === child.pid);
                expect(listed && readListedName(listed)).toBe("runs-then-replaced");
            } finally {
                child.kill();
                await child.exited;
            }
        }
    );

    test("the whole table agrees with ps on who is whose parent", () => {
        const fromPs = new Map(
            Bun.spawnSync(["ps", "-axo", "pid=,ppid="], { env: process.env })
                .stdout.toString()
                .trim()
                .split("\n")
                .map((line) => line.trim().split(/\s+/).map(Number) as [number, number])
        );
        const ours = listProcesses({ commands: false });
        const common = ours.filter((entry) => fromPs.has(entry.pid));
        // Processes start and end between the two reads; the survivors must agree.
        expect(common.length).toBeGreaterThan(ours.length * 0.9);
        expect(common.filter((entry) => fromPs.get(entry.pid) !== entry.ppid)).toEqual([]);
    });

    test("with usage: this process has its command and usage, and the table agrees with ps on groups", () => {
        const me = listProcessesWithUsage().find((entry) => entry.pid === process.pid);
        expect(me?.command).toContain("bun");
        expect(me?.usage?.rssBytes).toBeGreaterThan(0);
        const fromPs = Number(
            Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)], { env: process.env }).stdout.toString()
        );
        expect(me?.pgid).toBe(fromPs);
    });

    test.skipIf(process.platform !== "darwin")(
        "children and terminals from the kernel's own filters agree with the whole table",
        () => {
            const sorted = (pids: number[]) => [...pids].sort((a, b) => a - b);
            // A process can start or end between the table read and the filtered read (the suite's own workers
            // do, on this terminal), so compare up to three fresh pairs. A real disagreement repeats in all three.
            const agreement = (select: (table: ReturnType<typeof listProcesses>) => number[], read: () => number[]) => {
                let pair = { filtered: [] as number[], inTable: [] as number[] };

                for (let attempt = 0; attempt < 3; attempt++) {
                    const inTable = sorted(select(listProcesses({ commands: false })));
                    pair = { filtered: sorted(read()), inTable };

                    if (pair.filtered.join() === pair.inTable.join()) {
                        break;
                    }
                }

                return pair;
            };

            // launchd has most of the machine as children, other users' included.
            const launchd = agreement(
                (table) => table.filter((entry) => entry.ppid === 1 && entry.pid !== 1).map((entry) => entry.pid),
                () => childPids(1)
            );
            expect(launchd.filtered).toEqual(launchd.inTable);
            expect(descendantPids(process.ppid)).toContain(process.pid);

            const tty = listProcesses({ commands: false }).find((entry) => entry.tty !== null)?.tty;

            if (tty) {
                const terminal = agreement(
                    (table) => table.filter((entry) => entry.tty === tty).map((entry) => entry.pid),
                    () => processesOnTty(tty).map((entry) => entry.pid)
                );
                expect(terminal.filtered).toEqual(terminal.inTable);
            }
        }
    );

    test.skipIf(process.platform !== "darwin")("other users' rows cost exactly one ps, however many there are", () => {
        let rows: ReturnType<typeof listProcessesWithUsage> = [];
        const programs = spawnedPrograms(() => {
            rows = listProcessesWithUsage({ otherUsers: true });
        });

        expect(programs.filter((program) => PROCESS_TOOLS.test(program))).toEqual(["ps"]);
        // launchd is root's: its usage and command line come from that one ps.
        expect(rows.find((row) => row.pid === 1)?.usage?.rssBytes).toBeGreaterThan(0);
        expect(rows.find((row) => row.pid === 1)?.command).toBe("/sbin/launchd");

        // Without command lines: still one ps, still other users' usage, no command anywhere.
        const bare = spawnedPrograms(() => {
            rows = listProcessesWithUsage({ otherUsers: true, commands: false });
        });
        expect(bare.filter((program) => PROCESS_TOOLS.test(program))).toEqual(["ps"]);
        expect(rows.find((row) => row.pid === 1)?.usage?.rssBytes).toBeGreaterThan(0);
        expect(rows.filter((row) => row.command !== null)).toEqual([]);
    });

    test("sockets are readable here, so an empty list means none", () => {
        expect(canReadSockets()).toBe(true);
    });

    test("a server and its client socket in this process", () => {
        const port = server.port as number;
        expect(listListeningTcp().some((socket) => socket.pid === process.pid && socket.port === port)).toBe(true);
        expect(listeningPidsOnPort(port)).toEqual([process.pid]);
        expect(
            listSockets({ port })
                .map((socket) => [socket.pid, socket.state])
                .sort()
        ).toContainEqual([process.pid, "LISTEN"]);
        expect(
            listEstablishedTcp().some(
                (connection) => connection.pid === process.pid && connection.remotePort === port && connection.port > 0
            )
        ).toBe(true);
    });

    test("a name search leaves out this process and its ancestors, as pgrep does, unless asked", () => {
        const name = readProcess(process.pid)?.name ?? "";
        expect(findProcesses({ name }).map((entry) => entry.pid)).not.toContain(process.pid);
        expect(findProcesses({ name, includeAncestors: true }).map((entry) => entry.pid)).toContain(process.pid);
        expect(findProcesses({ command: process.argv[1] ?? "bun" }).map((entry) => entry.pid)).not.toContain(
            process.ppid
        );
        expect(findProcesses({ name, command: "no such command line anywhere", includeAncestors: true })).toEqual([]);
    });

    test("a listed name is the listing's own name where a per-row read would spawn a process", () => {
        const capture = spyOn(captureModule, "captureSync");
        const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
        const kernelOn = spyOn(os, "darwinKernel").mockReturnValue(false);

        try {
            expect(readListedName({ pid: process.pid, name: "worker.exe" })).toBe("worker.exe");
            platform.mockReturnValue("darwin");
            expect(readListedName({ pid: process.pid, name: "genesis-long-pro" })).toBe("genesis-long-pro");
            expect(capture).not.toHaveBeenCalled();
        } finally {
            kernelOn.mockRestore();
            platform.mockRestore();
            capture.mockRestore();
        }
    });

    test("a name the kernel cut matches only in full", async () => {
        // A real executable with a 25-byte name: the kernel name comes from the file, not from a symlink or a script.
        // A copy of {@link idleProgram} (on macOS an APFS clone, instant). The copy is a persistent fixture: a new
        // executable per run, deleted with the temp root, crashed syspolicyd on 2026-10-14.
        const darwin = process.platform === "darwin";
        const source = idleProgram.source;
        const { size, mtimeMs } = statSync(source);
        const exe = persistentFixture("genesis-long-process-name", `${source}:${size}:${mtimeMs}`, (path) =>
            copyFileSync(source, path, constants.COPYFILE_FICLONE)
        );
        const child = spawnIdle(exe);

        try {
            await waitForExec(child.pid);
            // The kernel keeps 16 bytes on macOS and 15 on Linux; neither cut is the process's name.
            expect(findProcesses({ name: "genesis-long-pro" }).map((entry) => entry.pid)).not.toContain(child.pid);
            expect(findProcesses({ name: "genesis-long-pr" }).map((entry) => entry.pid)).not.toContain(child.pid);
            expect(findProcesses({ name: "genesis-long-process-name" }).map((entry) => entry.pid)).toEqual([child.pid]);
            // A caller that names rows as `ps -o comm=` did gets the whole name, not the listing's cut one: argv[0] on
            // macOS, the executable's file name on Linux.
            const listed = listProcesses().find((entry) => entry.pid === child.pid);
            expect(listed?.name).not.toBe("genesis-long-process-name");
            expect(listed && readListedName(listed)).toBe(darwin ? exe : "genesis-long-process-name");
            const named = listProcessesWithUsage({ commands: false, names: true }).find((row) => row.pid === child.pid);
            expect(named?.listedName).toBe(darwin ? exe : "genesis-long-process-name");
        } finally {
            child.kill();
            await child.exited;
        }
    });
});
test("asking for the usage or CPU of no process starts no Windows CIM query", () => {
    const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
    const query = spyOn(cim, "listCimProcesses").mockReturnValue([]);

    try {
        expect(readProcessUsages([]).size).toBe(0);
        expect(readCpuPercents([]).size).toBe(0);
        expect(query.mock.calls.length).toBe(0);
        // A real request still asks once.
        readProcessUsages([1]);
        expect(query.mock.calls.length).toBe(1);
    } finally {
        platform.mockRestore();
        query.mockRestore();
    }
});

test("a Linux process whose cmdline cannot be read has no command, not [comm]", () => {
    const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
    const row = {
        pid: 51002,
        ppid: 1,
        pgid: 51002,
        uid: 1000,
        comm: "node",
        argv: [],
        state: "S",
        tty: null,
        startMs: 1000,
        cpuTimeMs: 0,
        rssBytes: 1,
        threads: 1,
    };
    const list = spyOn(linux, "listProcProcesses").mockReturnValue([
        row,
        { ...row, pid: 51003, argvUnreadable: true },
        { ...row, pid: 51004, state: "Z" },
    ]);

    try {
        // An empty command line that was read (a kernel thread, a zombie) is `[comm]`; a failed read is unknown.
        expect(listProcesses().map((entry) => entry.command)).toEqual(["[node]", null, "[node]"]);
    } finally {
        platform.mockRestore();
        list.mockRestore();
    }
});

test("commands: false asks the Linux reader to skip every cmdline, and commands: true does not", () => {
    const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
    const list = spyOn(linux, "listProcProcesses").mockReturnValue([]);

    try {
        listProcesses({ commands: false });
        listProcessesWithUsage({ commands: false });
        listProcesses();
        listProcessesWithUsage();
        expect(list.mock.calls.map(([, options]) => options?.argv)).toEqual([false, false, true, true]);
    } finally {
        platform.mockRestore();
        list.mockRestore();
    }
});

test("Linux open files read no network table for a process that holds no socket", () => {
    const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
    const fds = spyOn(linux, "listProcFds").mockReturnValue([{ fd: 3, target: "pipe:[77]", mode: "r" }]);
    const tcp = spyOn(linux, "readProcTcp").mockReturnValue([]);
    const udp = spyOn(linux, "readProcUdp").mockReturnValue([]);
    const cwd = spyOn(linux, "readProcCwd").mockReturnValue(null);
    const exe = spyOn(linux, "readProcExe").mockReturnValue(null);

    try {
        expect(listOpenFiles(81002)).toEqual([{ fd: "3r", type: "FIFO", name: "pipe" }]);
        expect(tcp.mock.calls.length + udp.mock.calls.length).toBe(0);
    } finally {
        for (const spy of [platform, fds, tcp, udp, cwd, exe]) {
            spy.mockRestore();
        }
    }
});

test("Linux open socket names normalize wildcard addresses for port descriptor matching", () => {
    const platform = spyOn(os, "processPlatform").mockReturnValue("linux");
    const fds = spyOn(linux, "listProcFds").mockReturnValue([
        { fd: 3, target: "socket:[101]", mode: "u" },
        { fd: 4, target: "socket:[102]", mode: "u" },
        { fd: 5, target: "socket:[103]", mode: "u" },
    ]);
    const tcp = spyOn(linux, "readProcTcp").mockReturnValue(
        ["0.0.0.0", "::", "::1"].map((localAddress, index) => ({
            localAddress,
            localPort: 8123,
            remoteAddress: "0.0.0.0",
            remotePort: 0,
            state: TCP_LISTEN,
            inode: 101 + index,
        }))
    );
    const udp = spyOn(linux, "readProcUdp").mockReturnValue([]);
    const cwd = spyOn(linux, "readProcCwd").mockReturnValue(null);
    const exe = spyOn(linux, "readProcExe").mockReturnValue(null);
    try {
        expect(listOpenFiles(81001)).toEqual([
            { fd: "3u", type: "IPv4", name: "TCP *:8123 (LISTEN)" },
            { fd: "4u", type: "IPv6", name: "TCP *:8123 (LISTEN)" },
            { fd: "5u", type: "IPv6", name: "TCP [::1]:8123 (LISTEN)" },
        ]);
    } finally {
        for (const spy of [platform, fds, tcp, udp, cwd, exe]) {
            spy.mockRestore();
        }
    }
});

// Moved from src/claude/lib/teams/status.test.ts with the function (2026-11-05): the same three cases, and a reader
// that throws is now the reader's own failure, since readProcessEnvironment never throws.
describe("signalProcessTree", () => {
    test("signals the descendants deepest first, the process itself last when asked, and skips one that ended", () => {
        const sent: string[] = [];
        const kill = (pid: number, signal: NodeJS.Signals) => {
            if (pid === 12) {
                throw new Error("ESRCH");
            }

            sent.push(`${pid} ${signal}`);
        };
        const descendants = () => [11, 12, 13];
        expect(signalProcessTree(10, { signal: "SIGKILL", includeSelf: true, descendants, kill })).toEqual([
            13, 11, 10,
        ]);
        expect(sent).toEqual(["13 SIGKILL", "11 SIGKILL", "10 SIGKILL"]);
        sent.length = 0;
        expect(signalProcessTree(10, { descendants, kill })).toEqual([13, 11]);
        expect(sent).toEqual(["13 SIGTERM", "11 SIGTERM"]);
    });
});

describe("readProcessEnvKeys falls back rather than inventing an account", () => {
    test("reads the requested key, its trailing newline cut", () => {
        const environment = () => ({ OTHER: "x", TOOLS_CLAUDE_ACCOUNT: "work laptop\n" });
        expect(readProcessEnvKeys(4242, ["TOOLS_CLAUDE_ACCOUNT"], environment)).toEqual({
            TOOLS_CLAUDE_ACCOUNT: "work laptop",
        });
    });

    test("an unreadable environment yields no keys, so callers fall back to the default account", () => {
        expect(readProcessEnvKeys(4242, ["TOOLS_CLAUDE_ACCOUNT"], () => null)).toEqual({});
    });

    test("a missing or empty key is simply absent", () => {
        const environment = () => ({ SOMETHING_ELSE: "1", TMUX_PANE: "" });
        expect(readProcessEnvKeys(4242, ["TOOLS_CLAUDE_ACCOUNT", "TMUX_PANE"], environment)).toEqual({});
    });
});

/**
 * The rows `ps -o pid=,ppid=,user=,state=,pcpu=,rss=,lstart=,command=` printed, which the task stop, the hub stop,
 * the services stop, peer delivery and the gate read through `readProcessRows` and `listProcessRows` (C49). One
 * contract, run against every adapter: the macOS kernel live, a Linux `/proc` fixture, and `ps` output fixtures where
 * no kernel reader works. The stops compare a table row with a later `readProcessRows` row before they signal, so
 * the two readers must agree on start time and command line.
 */
describe("the ps rows contract on every adapter", () => {
    interface Adapter {
        name: string;
        /** Processes the adapter knows. */
        pids: () => number[];
        /** A pid it does not know. */
        gone: number;
        /** Arranges the adapter and returns its restore. */
        install: () => () => void;
    }

    const linuxTable: LinuxProcess[] = [
        {
            pid: 4242,
            ppid: 1,
            pgid: 4242,
            uid: 1000,
            comm: "node",
            argv: ["node", "server.js", "--port", "3000"],
            state: "S",
            tty: null,
            startMs: 1_760_000_000_250,
            cpuTimeMs: 50,
            rssBytes: 4096 * 1024,
            threads: 2,
        },
        {
            pid: 4243,
            ppid: 4242,
            pgid: 4242,
            uid: 1000,
            comm: "esbuild",
            argv: ["/opt/esbuild dir/esbuild", "--service"],
            state: "R",
            tty: "pts/2",
            startMs: 1_760_000_100_999,
            cpuTimeMs: 10,
            rssBytes: 2048 * 1024,
            threads: 1,
        },
    ];

    const psTable = [
        "    1     0 root             Ss     0.0  14096 Tue Oct 13 15:32:57 2026     /sbin/launchd",
        " 4242     1 alice            S      1.5 123456 Tue Oct 13 15:40:01 2026     node server.js --port 3000",
        " 4243  4242 alice            R+    12.0  65432 Tue Oct 13 15:41:02 2026     /opt/esbuild dir/esbuild --service",
    ];

    /** `ps -p a,b -o …` prints only the asked rows; `ps -axo …` prints them all. */
    function psOutput(args: string[]): string {
        const asked = args.indexOf("-p");
        const wanted = asked === -1 ? null : new Set(args[asked + 1].split(",").map(Number));
        return psTable.filter((line) => wanted === null || wanted.has(Number(line.trim().split(/\s+/)[0]))).join("\n");
    }

    const adapters: Adapter[] = [
        {
            name: "the Linux /proc fixture",
            pids: () => [4242, 4243],
            gone: 4299,
            install: () => {
                const spies = [
                    spyOn(os, "processPlatform").mockReturnValue("linux"),
                    spyOn(linux, "listProcProcesses").mockReturnValue(linuxTable),
                    spyOn(linux, "readProcProcess").mockImplementation(
                        (pid) => linuxTable.find((entry) => entry.pid === pid) ?? null
                    ),
                ];
                return () => {
                    for (const spy of spies) {
                        spy.mockRestore();
                    }
                };
            },
        },
        {
            name: "ps output fixtures (no kernel reader)",
            pids: () => [1, 4242, 4243],
            gone: 4299,
            install: () => {
                const spies = [
                    spyOn(os, "processPlatform").mockReturnValue("darwin"),
                    spyOn(os, "darwinKernel").mockReturnValue(false),
                    spyOn(captureModule, "captureSync").mockImplementation((command, args) =>
                        command === "ps"
                            ? { stdout: psOutput(args), stderr: "", status: 0 }
                            : { stdout: "", stderr: "unexpected program", status: 1 }
                    ),
                    spyOn(captureModule, "capture").mockImplementation(async (command, args) =>
                        command === "ps"
                            ? { stdout: psOutput(args), stderr: "", status: 0 }
                            : { stdout: "", stderr: "unexpected program", status: 1 }
                    ),
                ];
                return () => {
                    for (const spy of spies) {
                        spy.mockRestore();
                    }
                };
            },
        },
        ...(process.platform === "darwin"
            ? [
                  {
                      name: "the macOS kernel, live",
                      pids: () => [process.pid, process.ppid],
                      gone: 99_999_999,
                      install: () => () => {},
                  },
              ]
            : []),
    ];

    for (const adapter of adapters) {
        describe(adapter.name, () => {
            test("readProcessRows answers each known pid as ps printed it and leaves a gone pid out", () => {
                const restore = adapter.install();

                try {
                    const rows = readProcessRows([...adapter.pids(), adapter.gone]);
                    expect([...rows.keys()].sort((a, b) => a - b)).toEqual(adapter.pids().sort((a, b) => a - b));

                    for (const [pid, row] of rows) {
                        expect(row.pid).toBe(pid);
                        expect(Number.isInteger(row.ppid) && row.ppid >= 0).toBe(true);
                        expect(row.user.length).toBeGreaterThan(0);
                        expect(row.stat.length).toBeGreaterThan(0);
                        expect(Number.isFinite(row.cpu) && row.cpu >= 0).toBe(true);
                        expect(Number.isInteger(row.rss) && row.rss >= 0).toBe(true);
                        // `lstart` prints whole seconds; the stops compare start times read at two moments.
                        expect(row.startTime === null || row.startTime.getMilliseconds() === 0).toBe(true);
                        expect(row.command.length).toBeGreaterThan(0);
                    }

                    expect(readProcessRows([]).size).toBe(0);
                } finally {
                    restore();
                }
            });

            test("listProcessRows holds every known pid, no pid 0, and agrees with readProcessRows", async () => {
                const restore = adapter.install();

                try {
                    const table = await listProcessRows();
                    const byPid = new Map(table.map((row) => [row.pid, row]));
                    const rows = readProcessRows(adapter.pids());

                    expect(byPid.has(0)).toBe(false);
                    expect(byPid.has(adapter.gone)).toBe(false);

                    for (const pid of adapter.pids()) {
                        const listed = byPid.get(pid);
                        const read = rows.get(pid);
                        expect({ pid, listed: listed !== undefined, read: read !== undefined }).toEqual({
                            pid,
                            listed: true,
                            read: true,
                        });
                        expect({
                            ppid: listed?.ppid,
                            startTime: listed?.startTime?.toISOString(),
                            command: listed?.command,
                        }).toEqual({
                            ppid: read?.ppid,
                            startTime: read?.startTime?.toISOString(),
                            command: read?.command,
                        });
                    }
                } finally {
                    restore();
                }
            });
        });
    }

    test("Linux rows carry the /proc fields in ps units: kilobytes, whole seconds, the argv joined", () => {
        const restore = adapters[0].install();

        try {
            const row = readProcessRows([4243]).get(4243);
            expect(row).toMatchObject({
                pid: 4243,
                ppid: 4242,
                stat: "R",
                rss: 2048,
                startTime: new Date(1_760_000_100_000),
                command: "/opt/esbuild dir/esbuild --service",
            });
        } finally {
            restore();
        }
    });

    test("without a kernel reader the rows are the ps lines, one ps per batch as before", () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("darwin");
        const kernelOff = spyOn(os, "darwinKernel").mockReturnValue(false);
        const capture = spyOn(captureModule, "captureSync").mockImplementation((_command, args) => ({
            stdout: psOutput(args),
            stderr: "",
            status: 0,
        }));

        try {
            const rows = readProcessRows([4243, 1]);
            expect(rows.get(4243)).toEqual(parsePsLine(psTable[2]) ?? undefined);
            expect(rows.get(1)?.command).toBe("/sbin/launchd");
            expect(capture.mock.calls.map(([command, args]) => [command, args])).toEqual([
                ["ps", ["-p", "4243,1", "-o", PS_COLUMNS_SPEC]],
            ]);
        } finally {
            capture.mockRestore();
            kernelOff.mockRestore();
            platform.mockRestore();
        }
    });

    /**
     * The same start second, up to the time zone: `bun test` runs in UTC while the `ps` child prints local time, and
     * the old reader parsed that local text in this process's zone. In a tool both are the local zone.
     */
    function sameLstartSecond(now: Date | null | undefined, was: Date | null | undefined): boolean {
        return !!now && !!was && Math.abs(now.getTime() - was.getTime()) % (15 * 60_000) === 0;
    }

    test.skipIf(process.platform !== "darwin")(
        "macOS: this user's rows cost no ps, and match the old batched ps reader field for field",
        () => {
            const pids = [process.pid, process.ppid];
            expect(
                spawnedPrograms(() => readProcessRows(pids)).filter((program) => PROCESS_TOOLS.test(program))
            ).toEqual([]);

            const read = readProcessRows(pids);
            const old = batchPsInfo(pids);

            // Not the state: this process runs while the kernel is read and sleeps while `ps` reads it.
            for (const pid of pids) {
                const now = read.get(pid);
                const was = old.get(pid);
                expect({ pid, ppid: now?.ppid, user: now?.user, command: now?.command }).toEqual({
                    pid,
                    ppid: was?.ppid,
                    user: was?.user,
                    command: was?.command,
                });
                expect(sameLstartSecond(now?.startTime, was?.startTime)).toBe(true);
            }
        }
    );

    test.skipIf(process.platform !== "darwin")(
        "macOS: the table keeps the order ps printed, so a first match is the same process",
        async () => {
            const [table, old] = await Promise.all([listProcessRows(), listPsTable({ timeoutMs: 10_000 })]);
            const oldPids = new Set(old.map((row) => row.pid));
            const listed = table.map((row) => row.pid).filter((pid) => oldPids.has(pid));
            const both = new Set(listed);
            expect(listed.length).toBeGreaterThan(10);
            expect(listed).toEqual(old.map((row) => row.pid).filter((pid) => both.has(pid)));
        }
    );

    test.skipIf(process.platform !== "darwin")(
        "macOS: another user's row comes from one ps and matches the old reader",
        () => {
            const commands = spawnedCommands(() => readProcessRows([1]));
            expect(commands.filter((argv) => PROCESS_TOOLS.test(argv[0] ?? ""))).toHaveLength(1);

            const now = readProcessRows([1]).get(1);
            const was = batchPsInfo([1]).get(1);
            expect({ user: now?.user, command: now?.command }).toEqual({ user: was?.user, command: was?.command });
            expect(sameLstartSecond(now?.startTime, was?.startTime)).toBe(true);
        }
    );
});
