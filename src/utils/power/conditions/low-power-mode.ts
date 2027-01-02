import { definePowerCondition } from "../define";
import { yesNo } from "./values";

export const lowPowerMode = definePowerCondition("lowPowerMode", {
    reads: "powerMode",
    word: "low-power",
    label: "Low Power Mode",
    value: yesNo,
    holds: (low, now) => (now.mode === null ? null : (now.mode === "low") === low),
    says: (low) => (low ? "Low Power Mode is on" : "Low Power Mode is off"),
    rule: (low) => (low ? "Low Power Mode is on" : "Low Power Mode is off"),
});
