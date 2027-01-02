import type { KeepAwakeSignal } from "@genesiscz/utils/macos/power";
import { definePowerCondition } from "../define";
import { appNames } from "./values";

function matches(names: readonly string[], now: KeepAwakeSignal): string[] {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    return [...new Set(now.owners.filter((owner) => wanted.has(owner.name.toLowerCase())).map((owner) => owner.name))];
}

/** Any of these programs, by the name that `pmset -g assertions` prints. */
export const keepAwakeBy = definePowerCondition("keepAwakeBy", {
    reads: "keepAwake",
    word: "keep-awake-by",
    label: "Kept awake by one of",
    value: appNames,
    holds: (names, now) => matches(names, now).length > 0,
    says: (names, now) => `${matches(names, now).join(", ")} keeps the Mac awake`,
    rule: (names) => `${names.join(" or ")} keeps the Mac awake`,
});
