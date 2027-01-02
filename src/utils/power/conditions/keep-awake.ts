import { definePowerCondition } from "../define";
import { yesNo } from "./values";

/** An app keeps the Mac awake (Amphetamine, caffeinate); a part of macOS that does it is not counted. */
export const keepAwake = definePowerCondition("keepAwake", {
    reads: "keepAwake",
    word: "keep-awake",
    label: "Kept awake by an app",
    value: yesNo,
    holds: (awake, now) => now.active === awake,
    says: (awake, now) => (awake ? `${now.by.join(", ")} keeps the Mac awake` : "no app keeps the Mac awake"),
    rule: (awake) => (awake ? "an app keeps the Mac awake" : "no app keeps the Mac awake"),
});
