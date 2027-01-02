import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

/** Never true on battery, or with a charger that does not say its rating. */
export const adapterWattsBelow = definePowerCondition("adapterWattsBelow", {
    reads: "battery",
    word: "adapter-below",
    label: "Charger rated under",
    value: numberFrom(1, 500, "W"),
    holds(watts, now) {
        const rated = now.adapter?.ratedWatts ?? null;
        return now.source !== "battery" && rated !== null && rated < watts;
    },
    says: (watts, now) => `the charger is rated ${now.adapter?.ratedWatts} W (under ${watts} W)`,
    rule: (watts) => `the charger is rated under ${watts} W`,
});
