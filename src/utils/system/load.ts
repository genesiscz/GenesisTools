import { cpus, loadavg } from "node:os";

/** The load averages of the last 1, 5 and 15 minutes, and the first one for each core. */
export interface MachineLoad {
    one: number;
    five: number;
    fifteen: number;
    cores: number;
    /** `one` divided by the cores: the number that means the same on every Mac. */
    perCore: number;
}

/** The only reader of the load average. Windows has none and says 0. */
export function readLoad(): MachineLoad {
    const [one = 0, five = 0, fifteen = 0] = loadavg();
    const cores = Math.max(1, cpus().length);
    return { one, five, fifteen, cores, perCore: one / cores };
}
