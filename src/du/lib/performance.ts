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

export function performanceOption(): Option {
    return new Option(
        "--performance <mode>",
        "How much of the Mac to use: auto follows the load during the scan, low yields to other work"
    )
        .choices(PERFORMANCE_MODES)
        .default("auto");
}
