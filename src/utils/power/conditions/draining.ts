import { definePowerCondition } from "../define";
import { flag } from "./values";

/** On battery, or on a charger too weak for the work of the Mac. */
export const draining = definePowerCondition("draining", {
    reads: "battery",
    word: "draining",
    label: "Battery gives power",
    value: flag,
    holds: (_on, now) => now.battery?.state === "discharging" || (now.flow.batteryWatts ?? 0) > 0,
    says: (_on, now) =>
        now.source === "battery"
            ? "the battery gives power"
            : `the battery gives ${now.flow.batteryWatts ?? 0} W beside the charger`,
    rule: () => "the battery gives power",
});
