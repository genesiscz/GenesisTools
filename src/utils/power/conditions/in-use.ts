import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

/** The keyboard or the pointer was used in the last minutes, and the screen is not locked. */
export const inUse = definePowerCondition("inUse", {
    reads: "presence",
    word: "in-use",
    label: "Somebody used the Mac in the last",
    value: numberFrom(1, 240, "min"),
    holds(minutes, now) {
        if (now.locked === true) {
            return false;
        }

        // No idle time means a Mac too busy to answer, the worst moment to start heavy work.
        return now.idleSeconds === null || now.idleSeconds < minutes * 60;
    },
    says(minutes, { idleSeconds, isAtLeast }) {
        if (idleSeconds === null) {
            return "the Mac did not say when it was last used";
        }

        const ago = idleSeconds < 60 ? `${idleSeconds} s` : `${Math.floor(idleSeconds / 60)} min`;
        return `somebody used the Mac ${ago} ago${isAtLeast ? " or earlier" : ""} (under ${minutes} min)`;
    },
    rule: (minutes) => `somebody used the Mac in the last ${minutes} min`,
});
