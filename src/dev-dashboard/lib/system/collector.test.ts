import { describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { logger } from "@genesiscz/utils/logger";
import { batterySignalFromPmset } from "@genesiscz/utils/macos/power";
import * as captureModule from "@genesiscz/utils/process/capture";
import * as os from "@genesiscz/utils/process/os";
import {
    batteryPulse,
    collectHostMetrics,
    type HostSources,
    parseCpuIdlePct,
    parseDfRoot,
    parseMemoryFreePct,
    parseVmStat,
    parseWifiSsid,
} from "./collector";

const TOP_OUT = `Processes: 1790 total, 17 running, 1773 sleeping, 14680 threads
2026/05/15 16:45:26
Load Avg: 17.30, 24.84, 21.08
CPU usage: 58.2% user, 25.24% sys, 16.72% idle
SharedLibs: 1583M resident, 216M data, 472M linkedit.`;

const VMSTAT_OUT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              157320.
Pages active:                           2287697.
Pages inactive:                         2280455.
Pages speculative:                         5348.
Pages throttled:                              0.
Pages wired down:                        781045.
Pages purgeable:                          24103.
Pages occupied by compressor:            2818240.`;

const DF_OUT = `Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on
/dev/disk3s1s1   971350180  12165836  22515576    36%  455008 225155760    0%   /`;

const WIFI_CONNECTED = "Current Wi-Fi Network: MyHomeNet";
const WIFI_NOT_ASSOCIATED = "You are not associated with an AirPort network.";

describe("parseCpuIdlePct", () => {
    test("returns 100 - idle rounded to 1 decimal", () => {
        expect(parseCpuIdlePct(TOP_OUT)).toBe(83.3);
    });

    test("returns null on unparseable output", () => {
        expect(parseCpuIdlePct("garbage")).toBeNull();
    });
});

describe("parseMemoryFreePct", () => {
    test("parses system-wide free percentage", () => {
        const out = "System-wide memory free percentage: 65%";
        expect(parseMemoryFreePct(out)).toBe(65);
    });

    test("returns null when missing", () => {
        expect(parseMemoryFreePct("no stats")).toBeNull();
    });
});

describe("parseVmStat", () => {
    test("sums active + wired + compressed times page size", () => {
        const expected = (2287697 + 781045 + 2818240) * 16384;
        expect(parseVmStat(VMSTAT_OUT, 16384)).toEqual({ usedBytes: expected });
    });
});

describe("batteryPulse", () => {
    const read = (source: "ac" | "battery", charge: string | null) =>
        batteryPulse({
            ok: true,
            value: batterySignalFromPmset(
                `Now drawing from '${source === "ac" ? "AC" : "Battery"} Power'\n${charge ? ` -InternalBattery-0 (id=1)\t${charge} present: true` : ""}`
            )!,
        });

    test("percent and state as the page shows them", () => {
        expect(read("battery", "93%; discharging; 1:42 remaining")).toEqual({ pct: 93, state: "discharging" });
        expect(read("ac", "80%; AC attached; not charging")).toEqual({ pct: 80, state: "not charging" });
    });

    test("nulls for a Mac without a battery and for a read that failed", () => {
        expect(read("ac", null)).toEqual({ pct: null, state: null });
        expect(batteryPulse({ ok: false, reason: "no ioreg" })).toEqual({ pct: null, state: null });
    });
});

describe("parseDfRoot", () => {
    test("converts 1K blocks to bytes", () => {
        expect(parseDfRoot(DF_OUT)).toEqual({
            freeBytes: 22515576 * 1024,
            totalBytes: 971350180 * 1024,
        });
    });

    test("returns nulls on bad output", () => {
        expect(parseDfRoot("Filesystem\n")).toEqual({ freeBytes: null, totalBytes: null });
    });
});

describe("parseWifiSsid", () => {
    test("parses connected network", () => {
        expect(parseWifiSsid(WIFI_CONNECTED)).toBe("MyHomeNet");
    });

    test("returns null when not associated", () => {
        expect(parseWifiSsid(WIFI_NOT_ASSOCIATED)).toBeNull();
    });
});

describe("collectTopProcesses", () => {
    test("returns the largest RSS rows and requests cross-user usage once", async () => {
        const entry = (pid: number, rssBytes: number) => ({
            pid,
            ppid: 1,
            pgid: 1,
            uid: 1000,
            name: "fixture",
            command: "fixture",
            tty: null,
            startMs: null,
            zombie: false,
            state: "S",
            usage: { pid, rssBytes, cpuTimeMs: 0, threads: 1, running: false },
        });
        const read = mock(() => [entry(4000001, 20), entry(4000002, 90), entry(4000003, 50)]);
        const { collectTopProcesses } = await import("./collector");
        const result = await collectTopProcesses(2, read);
        expect(result.map(({ pid, rssBytes }) => ({ pid, rssBytes }))).toEqual([
            { pid: 4000002, rssBytes: 90 },
            { pid: 4000003, rssBytes: 50 },
        ]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith({ otherUsers: true, commands: false });
    });

    test("on Windows the names come from the snapshot, with no CIM query per row", async () => {
        const platform = spyOn(os, "processPlatform").mockReturnValue("win32");
        const capture = spyOn(captureModule, "captureSync");
        const entry = (pid: number, name: string, rssBytes: number) => ({
            pid,
            ppid: 4,
            pgid: null,
            uid: null,
            name,
            command: null,
            tty: null,
            startMs: null,
            zombie: false,
            state: "?",
            usage: { pid, rssBytes, cpuTimeMs: 0, threads: 1, running: null },
        });

        try {
            const { collectTopProcesses } = await import("./collector");
            const result = await collectTopProcesses(2, () => [entry(10, "chrome.exe", 90), entry(11, "Code.exe", 50)]);

            expect(result.map((row) => row.pid)).toEqual([10, 11]);
            expect(result.every((row) => row.name.length > 0)).toBe(true);
            expect(capture).not.toHaveBeenCalled();
        } finally {
            platform.mockRestore();
            capture.mockRestore();
        }
    });
});

describe("runShell", () => {
    test("logs at debug level when the spawned command fails to spawn", async () => {
        const debugSpy = mock(() => {});
        const original = logger.debug;
        logger.debug = debugSpy;

        try {
            const { runShell } = await import("./collector");
            const result = await runShell(["/nonexistent-binary-xyz123"]);

            expect(result).toBeNull();
            expect(debugSpy).toHaveBeenCalled();
        } finally {
            logger.debug = original;
        }
    });

    test("logs at debug level when the command exits non-zero, including captured stderr", async () => {
        const debugSpy = mock((..._args: unknown[]) => {});
        const original = logger.debug;
        logger.debug = debugSpy;

        try {
            const { runShell } = await import("./collector");
            const result = await runShell(["sh", "-c", "echo 'boom' >&2; exit 1"]);

            expect(result).toBeNull();
            expect(debugSpy).toHaveBeenCalled();
            const [payload] = debugSpy.mock.calls[0] ?? [];
            expect((payload as { stderr?: string }).stderr).toContain("boom");
        } finally {
            logger.debug = original;
        }
    });
});

function systemText(command: string, args: string[]): string {
    return spawnSync(command, args, { encoding: "utf8" }).stdout ?? "";
}

/** `vm.swapusage: total = 2048.00M  used = 1024.50M  free = ...` in bytes. */
function parseSwapUsage(text: string): { totalBytes: number; usedBytes: number } {
    const megabytes = (label: string) => Number(text.match(new RegExp(`${label} = ([\\d.]+)M`))?.[1]);
    return {
        totalBytes: Math.round(megabytes("total") * 1024 * 1024),
        usedBytes: Math.round(megabytes("used") * 1024 * 1024),
    };
}

describe.skipIf(process.platform !== "darwin")("collectPulse on this Mac", () => {
    test("answers every field the dashboard shows, in range and in agreement with the system tools", async () => {
        const { collectPulse } = await import("./collector");
        const pulse = await collectPulse();
        const memSize = Number(systemText("sysctl", ["-n", "hw.memsize"]).trim());
        const pageSize = Number(systemText("sysctl", ["-n", "hw.pagesize"]).trim());
        const vmUsed = parseVmStat(systemText("vm_stat", []), pageSize).usedBytes;
        const freePct = parseMemoryFreePct(systemText("memory_pressure", []));
        const swap = parseSwapUsage(systemText("sysctl", ["vm.swapusage"]));
        const df = parseDfRoot(systemText("df", ["-k", "/"]));

        // A null anywhere below becomes NaN, which fails every comparison.
        expect(pulse.cpuPct ?? Number.NaN).toBeGreaterThanOrEqual(0);
        expect(pulse.cpuPct ?? Number.NaN).toBeLessThanOrEqual(100);
        expect(pulse.memTotalBytes).toBe(memSize);
        // Memory moves between the two reads; a tenth of the used figure is far more than it moves in a second.
        expect(Math.abs((pulse.memUsedBytes ?? Number.NaN) - vmUsed)).toBeLessThan(vmUsed * 0.1);
        expect(Number.isInteger(pulse.memFreePct)).toBe(true);
        expect(Math.abs((pulse.memFreePct ?? Number.NaN) - (freePct ?? Number.NaN))).toBeLessThanOrEqual(5);
        expect(pulse.swapTotalBytes).toBe(swap.totalBytes);
        // Swap use moves between the reads, and `sysctl` prints it in megabytes with two decimals.
        expect(Math.abs((pulse.swapUsedBytes ?? Number.NaN) - swap.usedBytes)).toBeLessThan(256 * 1024 * 1024);
        expect(pulse.diskTotalBytes).toBe(df.totalBytes);
        expect(Math.abs((pulse.diskFreeBytes ?? Number.NaN) - (df.freeBytes ?? Number.NaN))).toBeLessThan(1024 ** 3);
        expect(pulse.topProcesses.length).toBeGreaterThan(0);
        expect(pulse.topProcesses.length).toBeLessThanOrEqual(5);

        for (const proc of pulse.topProcesses) {
            expect(proc.pid).toBeGreaterThan(0);
            expect(proc.name.length).toBeGreaterThan(0);
            expect(proc.rssBytes).toBeGreaterThan(0);
        }

        expect(pulse.batteryPct === null || (pulse.batteryPct >= 0 && pulse.batteryPct <= 100)).toBe(true);
        expect(pulse.batteryState === null || typeof pulse.batteryState === "string").toBe(true);
        expect(pulse.wifiSsid === null || typeof pulse.wifiSsid === "string").toBe(true);
        expect(pulse.publicIp).toBeNull();
        expect(Number.isNaN(Date.parse(pulse.capturedAt))).toBe(false);
    });

    test("a pulse right after another still answers a CPU figure", async () => {
        const { collectPulse } = await import("./collector");
        await collectPulse();
        const second = await collectPulse();

        expect(second.cpuPct ?? Number.NaN).toBeGreaterThanOrEqual(0);
        expect(second.cpuPct ?? Number.NaN).toBeLessThanOrEqual(100);
    });

    test("spawns only what the kernel reads cannot answer: battery, Wi-Fi and the top processes", async () => {
        const spawnSpy = mock(Bun.spawn);
        const original = Bun.spawn;
        // @ts-expect-error -- intentional test override
        Bun.spawn = spawnSpy;

        try {
            const { collectPulse } = await import("./collector");
            await collectPulse();
        } finally {
            Bun.spawn = original;
        }

        const spawned = spawnSpy.mock.calls.map((call) => (Array.isArray(call[0]) ? String(call[0][0]) : "?"));
        expect(spawned.filter((cmd) => ["top", "vm_stat", "sysctl", "memory_pressure", "df"].includes(cmd))).toEqual(
            []
        );
    });
});

describe.skipIf(process.platform === "darwin")("collectPulse off macOS", () => {
    test("answers a whole snapshot through the command fallbacks, with null where a command is missing", async () => {
        const { collectPulse } = await import("./collector");
        const pulse = await collectPulse();

        expect(pulse.cpuPct === null || typeof pulse.cpuPct === "number").toBe(true);
        expect(pulse.memTotalBytes === null || typeof pulse.memTotalBytes === "number").toBe(true);
        expect(Array.isArray(pulse.topProcesses)).toBe(true);
        expect(Number.isNaN(Date.parse(pulse.capturedAt))).toBe(false);
    });
});

describe("collectHostMetrics", () => {
    const shellOutputs: Record<string, string> = {
        "top -l 1 -n 0": TOP_OUT,
        vm_stat: VMSTAT_OUT,
        "sysctl -n hw.pagesize": "16384\n",
        "sysctl -n hw.memsize": "68719476736\n",
        memory_pressure: "System-wide memory free percentage: 65%",
        "sysctl vm.swapusage": "vm.swapusage: total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)",
    };

    function sources(kernelWorks: boolean): { sources: HostSources; ran: string[] } {
        const ran: string[] = [];
        return {
            ran,
            sources: {
                kernel: {
                    available: () => true,
                    cpuBusyPercent: async () => (kernelWorks ? 12.5 : null),
                    vmPages: () =>
                        kernelWorks
                            ? {
                                  pageSize: 16384,
                                  free: 0,
                                  active: 1,
                                  inactive: 0,
                                  speculative: 0,
                                  throttled: 0,
                                  wired: 1,
                                  purgeable: 0,
                                  compressed: 1,
                              }
                            : null,
                    memorySizeBytes: () => (kernelWorks ? 1000 : null),
                    memoryFreePercent: () => (kernelWorks ? 40 : null),
                    swap: () => (kernelWorks ? { totalBytes: 10, usedBytes: 5, freeBytes: 5, encrypted: true } : null),
                },
                shell: async (cmd) => {
                    ran.push(cmd.join(" "));
                    return shellOutputs[cmd.join(" ")] ?? null;
                },
            },
        };
    }

    test("a loaded library whose reads fail falls back to the commands for each figure", async () => {
        const { sources: failing } = sources(false);

        const metrics = await collectHostMetrics(failing);

        expect(metrics.cpu).toBe(83.3);
        expect(metrics.mem).toEqual({
            used: (2287697 + 781045 + 2818240) * 16384,
            total: 68719476736,
            freePct: 65,
        });
        expect(metrics.swap.used).toBe(1024 * 1024 * 1024);
    });

    test("a kernel that answers runs no command", async () => {
        const { sources: working, ran } = sources(true);

        const metrics = await collectHostMetrics(working);

        expect(metrics.cpu).toBe(12.5);
        expect(metrics.mem).toEqual({ used: 3 * 16384, total: 1000, freePct: 40 });
        expect(metrics.swap).toEqual({ used: 5, total: 10 });
        expect(ran).toEqual([]);
    });
});
