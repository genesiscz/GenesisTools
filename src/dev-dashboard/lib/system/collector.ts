import { statfsSync } from "node:fs";
import { parseSwapUsage } from "@app/macos/lib/swap/scanner";
import { logger } from "@genesiscz/utils/logger";
import {
    hostStatsAvailable,
    readMemoryFreePercent,
    readMemorySizeBytes,
    readSwapUsage,
    readVmPageCounts,
    type SwapUsage,
    sampleCpuBusyPercent,
    type VmPageCounts,
} from "@genesiscz/utils/macos/host-stats";
import { type BatterySignal, readBatterySignal, type SignalRead } from "@genesiscz/utils/macos/power";
import { listProcessesWithUsage, readListedName } from "@genesiscz/utils/process/processes";
import { friendlyProcessName } from "./processes";
import type { PulseSnapshot, TopProcess } from "./types";

export function parseCpuIdlePct(topOut: string): number | null {
    const m = topOut.match(/CPU usage:.*?([\d.]+)%\s+idle/);

    if (!m) {
        return null;
    }

    const idle = Number.parseFloat(m[1]);

    if (Number.isNaN(idle)) {
        return null;
    }

    return Math.round((100 - idle) * 10) / 10;
}

export function parseMemoryFreePct(memoryPressureOut: string): number | null {
    const m = memoryPressureOut.match(/System-wide memory free percentage:\s*(\d+)%/);

    if (!m) {
        return null;
    }

    const pct = Number.parseInt(m[1], 10);

    if (Number.isNaN(pct)) {
        return null;
    }

    return pct;
}

export function parseVmStat(vmStatOut: string, pageSize: number): { usedBytes: number } {
    const pages = (label: string): number => {
        const re = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(\\d+)`);
        const m = vmStatOut.match(re);

        if (!m) {
            return 0;
        }

        return Number.parseInt(m[1], 10);
    };

    const active = pages("Pages active:");
    const wired = pages("Pages wired down:");
    const compressed = pages("Pages occupied by compressor:");
    return { usedBytes: (active + wired + compressed) * pageSize };
}

export function parseDfRoot(dfOut: string): { freeBytes: number | null; totalBytes: number | null } {
    const lines = dfOut.trim().split("\n");

    if (lines.length < 2) {
        return { freeBytes: null, totalBytes: null };
    }

    const parts = lines[lines.length - 1].trim().split(/\s+/);

    if (parts.length < 4) {
        return { freeBytes: null, totalBytes: null };
    }

    const totalKb = Number.parseInt(parts[1], 10);
    const availKb = Number.parseInt(parts[3], 10);

    if (Number.isNaN(totalKb) || Number.isNaN(availKb)) {
        return { freeBytes: null, totalBytes: null };
    }

    return { freeBytes: availKb * 1024, totalBytes: totalKb * 1024 };
}

export function parseWifiSsid(out: string): string | null {
    const m = out.match(/Current Wi-Fi Network:\s*(.+)\s*$/m);

    if (!m) {
        return null;
    }

    return m[1].trim();
}

export async function runShell(cmd: string[]): Promise<string | null> {
    try {
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        await proc.exited;

        if (proc.exitCode !== 0) {
            logger.debug({ cmd, exitCode: proc.exitCode, stderr: err }, "[dev-dashboard] runShell failed");
            return null;
        }

        return out;
    } catch (err) {
        logger.debug({ cmd, err }, "[dev-dashboard] runShell spawn failed");
        return null;
    }
}

/** Where the CPU, memory and swap figures come from: the kernel first, the commands for whatever it could not read. */
export interface HostSources {
    kernel: {
        available: () => boolean;
        cpuBusyPercent: () => Promise<number | null>;
        vmPages: () => VmPageCounts | null;
        memorySizeBytes: () => number | null;
        memoryFreePercent: () => number | null;
        swap: () => SwapUsage | null;
    };
    shell: (cmd: string[]) => Promise<string | null>;
}

const HOST_SOURCES: HostSources = {
    kernel: {
        available: hostStatsAvailable,
        cpuBusyPercent: () => sampleCpuBusyPercent(),
        vmPages: readVmPageCounts,
        memorySizeBytes: readMemorySizeBytes,
        memoryFreePercent: readMemoryFreePercent,
        swap: readSwapUsage,
    },
    shell: runShell,
};

/**
 * Busy CPU percent. On macOS from the kernel's tick counters: the average since the previous pulse (the first pulse
 * of a process waits a second for its second reading, about half of what `top -l 1` took). `top -l 1 -n 0` cost
 * about 2.0 s of CPU per pulse and runs only when the kernel read is unavailable or fails.
 */
async function collectCpu(sources: HostSources): Promise<number | null> {
    const busy = sources.kernel.available() ? await sources.kernel.cpuBusyPercent() : null;

    if (busy !== null) {
        return busy;
    }

    const out = await sources.shell(["top", "-l", "1", "-n", "0"]);

    if (out === null) {
        return null;
    }

    return parseCpuIdlePct(out);
}

type MemFigures = { used: number | null; total: number | null; freePct: number | null };

async function memFromCommands(shell: HostSources["shell"]): Promise<MemFigures> {
    const [vmStat, pageSizeOut, memSizeOut, memoryPressure] = await Promise.all([
        shell(["vm_stat"]),
        shell(["sysctl", "-n", "hw.pagesize"]),
        shell(["sysctl", "-n", "hw.memsize"]),
        shell(["memory_pressure"]),
    ]);

    const total = memSizeOut === null ? null : Number.parseInt(memSizeOut.trim(), 10);
    const pageSize = pageSizeOut === null ? null : Number.parseInt(pageSizeOut.trim(), 10);
    const freePct = memoryPressure === null ? null : parseMemoryFreePct(memoryPressure);

    if (vmStat === null || pageSize === null || Number.isNaN(pageSize)) {
        return { used: null, total: total !== null && !Number.isNaN(total) ? total : null, freePct };
    }

    const { usedBytes } = parseVmStat(vmStat, pageSize);
    return { used: usedBytes, total: total !== null && !Number.isNaN(total) ? total : null, freePct };
}

async function collectMem(sources: HostSources): Promise<MemFigures> {
    if (!sources.kernel.available()) {
        return memFromCommands(sources.shell);
    }

    const pages = sources.kernel.vmPages();
    const kernel: MemFigures = {
        used: pages === null ? null : (pages.active + pages.wired + pages.compressed) * pages.pageSize,
        total: sources.kernel.memorySizeBytes(),
        freePct: sources.kernel.memoryFreePercent(),
    };

    if (kernel.used !== null && kernel.total !== null && kernel.freePct !== null) {
        return kernel;
    }

    // Only the figures the kernel could not give come from the commands.
    const commands = await memFromCommands(sources.shell);
    return {
        used: kernel.used ?? commands.used,
        total: kernel.total ?? commands.total,
        freePct: kernel.freePct ?? commands.freePct,
    };
}

async function collectSwap(sources: HostSources): Promise<{ used: number | null; total: number | null }> {
    const swap = sources.kernel.available() ? sources.kernel.swap() : null;

    if (swap) {
        return { used: swap.usedBytes, total: swap.totalBytes };
    }

    const out = await sources.shell(["sysctl", "vm.swapusage"]);

    if (out === null) {
        return { used: null, total: null };
    }

    const parsed = parseSwapUsage(out);
    return { used: parsed.usedBytes, total: parsed.totalBytes };
}

/** CPU, memory and swap, each from the kernel when it answers and from the commands when it does not. */
export async function collectHostMetrics(sources: HostSources = HOST_SOURCES): Promise<{
    cpu: number | null;
    mem: MemFigures;
    swap: { used: number | null; total: number | null };
}> {
    const [cpu, mem, swap] = await Promise.all([collectCpu(sources), collectMem(sources), collectSwap(sources)]);
    return { cpu, mem, swap };
}

/** Percent and state as the page shows them ("not charging"); nulls for a Mac without a battery and for a failed read. */
export function batteryPulse(read: SignalRead<BatterySignal>): { pct: number | null; state: string | null } {
    const battery = read.ok ? read.value.battery : null;
    return { pct: battery?.percent ?? null, state: battery?.state.replace("-", " ") ?? null };
}

/** Only a Mac has the two readers: elsewhere each pulse, every few seconds, would log a warning. */
async function collectBattery(): Promise<{ pct: number | null; state: string | null }> {
    return process.platform === "darwin" ? batteryPulse(await readBatterySignal()) : { pct: null, state: null };
}

/** The root volume, from `statfs` (the same numbers `df -k /` prints); `df` only when `statfs` fails. */
async function collectDisk(): Promise<{ free: number | null; total: number | null }> {
    try {
        const stats = statfsSync("/");
        return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
    } catch (err) {
        logger.debug({ err }, "[dev-dashboard] statfs of / failed; asking df");
    }

    const out = await runShell(["df", "-k", "/"]);

    if (out === null) {
        return { free: null, total: null };
    }

    const { freeBytes, totalBytes } = parseDfRoot(out);
    return { free: freeBytes, total: totalBytes };
}

let wifiInterface: string | null = null;

async function resolveWifiInterface(): Promise<string> {
    if (wifiInterface) {
        return wifiInterface;
    }

    const out = await runShell(["networksetup", "-listallhardwareports"]);

    if (out !== null) {
        const blocks = out.split(/\n\s*\n/);
        for (const block of blocks) {
            if (/Hardware Port:\s*Wi-Fi/i.test(block)) {
                const match = block.match(/Device:\s*(\S+)/);
                if (match) {
                    wifiInterface = match[1];
                    return wifiInterface;
                }
            }
        }
    }

    wifiInterface = "en0";
    return wifiInterface;
}

async function collectWifi(): Promise<string | null> {
    const iface = await resolveWifiInterface();
    const out = await runShell(["networksetup", "-getairportnetwork", iface]);

    if (out === null) {
        return null;
    }

    return parseWifiSsid(out);
}

export async function collectTopProcesses(limit = 5, read = listProcessesWithUsage): Promise<TopProcess[]> {
    // Named as `ps -o comm=` printed them, after the cut to `limit` rows: a name costs a kernel read per row, and a
    // hard-linked launcher such as `gt-hub` keeps its own name instead of its executable's `bun`.
    return read({ otherUsers: true, commands: false })
        .sort((a, b) => (b.usage?.rssBytes ?? 0) - (a.usage?.rssBytes ?? 0))
        .slice(0, limit)
        .map((entry) => ({
            pid: entry.pid,
            name: friendlyProcessName(readListedName(entry)),
            rssBytes: entry.usage?.rssBytes ?? 0,
        }));
}

export async function collectPulse(): Promise<PulseSnapshot> {
    const [{ cpu, mem, swap }, battery, disk, wifi, topProcesses] = await Promise.all([
        collectHostMetrics(),
        collectBattery(),
        collectDisk(),
        collectWifi(),
        collectTopProcesses(),
    ]);

    return {
        cpuPct: cpu,
        memUsedBytes: mem.used,
        memTotalBytes: mem.total,
        memFreePct: mem.freePct,
        swapUsedBytes: swap.used,
        swapTotalBytes: swap.total,
        batteryPct: battery.pct,
        batteryState: battery.state,
        diskFreeBytes: disk.free,
        diskTotalBytes: disk.total,
        wifiSsid: wifi,
        publicIp: null,
        topProcesses,
        capturedAt: new Date().toISOString(),
    };
}
