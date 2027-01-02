import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

/** Never true on a Mac without a battery. */
export const batteryBelow = definePowerCondition("batteryBelow", {
    reads: "battery",
    word: "below",
    label: "Battery under",
    value: numberFrom(1, 100, "%"),
    holds: (percent, now) => now.battery !== null && now.battery.percent < percent,
    says: (percent, now) => `the battery is at ${now.battery?.percent ?? null}% (under ${percent}%)`,
    rule: (percent) => `the battery is under ${percent}%`,
});
