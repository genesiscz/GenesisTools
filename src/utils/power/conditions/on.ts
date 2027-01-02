import { definePowerCondition } from "../define";
import { oneOf } from "./values";

export const on = definePowerCondition("on", {
    reads: "battery",
    word: "on",
    label: "Power source is",
    value: oneOf(["battery", "ac"]),
    // A UPS is neither: a rule for wall power must not run while the UPS feeds the Mac.
    holds: (source, now) => now.source === source,
    says: (source) => (source === "battery" ? "the Mac is on battery" : "the Mac is on AC power"),
    rule: (source) => (source === "battery" ? "the Mac is on battery" : "the Mac is on AC power"),
});
