import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

export const systemWattsAbove = definePowerCondition("systemWattsAbove", {
    reads: "battery",
    word: "system-above",
    label: "The Mac draws over",
    value: numberFrom(1, 1000, "W"),
    holds: (watts, now) => (now.flow.systemWatts === null ? null : now.flow.systemWatts > watts),
    says: (watts, now) => `the Mac draws ${now.flow.systemWatts} W (over ${watts} W)`,
    rule: (watts) => `the Mac draws over ${watts} W`,
});
