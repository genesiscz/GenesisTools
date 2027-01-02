import { availableParallelism, loadavg } from "node:os";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { Option } from "commander";

/**
 * How much of the Mac a scan takes. The native core owns what a mode means (`level_threads` and the pacer in
 * native/clonesize.c): `auto` follows the load while the scan runs, the others stay at one level.
 */
export const PERFORMANCE_MODES = ["auto", "low", "balanced", "fast"] as const;
export type PerformanceMode = (typeof PERFORMANCE_MODES)[number];

/** The number `clonesize_set_performance` takes: the position in the C enum. */
export function performanceCode(mode: PerformanceMode = "auto"): number {
    return PERFORMANCE_MODES.indexOf(mode);
}

/**
 * The worker count of a level for an engine without a pacer (`--engine bun`): `level_threads` of native/clonesize.c.
 * `auto` takes the level from the load at the start, as the C core's first guess does.
 */
export function levelThreads(mode: PerformanceMode = "auto", machine: { load?: number; cpus?: number } = {}): number {
    const cpus = machine.cpus ?? availableParallelism();
    let level = mode;

    if (level === "auto") {
        const busy = (100 * (machine.load ?? loadavg()[0])) / cpus;
        level = busy >= 70 ? "low" : busy < 40 ? "fast" : "balanced";
    }

    return Math.min(level === "low" ? 1 : level === "fast" ? 4 : 2, cpus);
}

export function performanceOption(): Option {
    return new Option(
        "--performance [mode]",
        `How much of the Mac to use (${PERFORMANCE_MODES.join(", ")}): auto follows the load during the scan, low yields to other work`
    ).default("auto");
}

/** The mode the flag names; a bare or unknown value lists the modes. Null means stop. */
export function pickPerformance(given: unknown, subcommand: string): Promise<PerformanceMode | null> {
    return pickEnumFlag({
        tool: "tools du",
        subcommand: [subcommand],
        flag: "--performance",
        given,
        values: PERFORMANCE_MODES,
        fallback: "auto",
    });
}
