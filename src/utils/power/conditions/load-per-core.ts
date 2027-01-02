import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

/** The load average of the last minute for each core: 1 is a Mac with exactly as much work as cores. */
export const loadPerCore = definePowerCondition("loadPerCore", {
    reads: "load",
    word: "load",
    label: "Load for each core over",
    value: numberFrom(0.1, 100, "per core"),
    holds: (limit, now) => now.perCore > limit,
    says: (limit, now) => `the load is ${now.perCore.toFixed(1)} per core (over ${limit})`,
    rule: (limit) => `the load is over ${limit} per core`,
});
