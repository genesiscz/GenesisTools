import { type LidSignal, readLidSignal } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";

const shape = { lidClosed: z.boolean().optional() };

/** The lid of a laptop; a Mac without one says null. */
class LidDetector extends PowerDetector<LidSignal, typeof shape> {
    readonly label = "Lid";
    readonly assume: DetectorAssume<LidSignal, typeof shape> = {
        shape,
        words: [
            {
                help: "lid-closed",
                parse: (word, value) => (word === "lid-closed" && value === undefined ? { lidClosed: true } : null),
            },
            {
                help: "lid-open",
                parse: (word, value) => (word === "lid-open" && value === undefined ? { lidClosed: false } : null),
            },
        ],
        lay: ({ lidClosed }) => (lidClosed === undefined ? null : { lidClosed }),
    };

    read() {
        return readLidSignal();
    }

    rows({ lidClosed }: LidSignal): StatusRow[] {
        return [["Lid", lidClosed === null ? "no lid" : lidClosed ? "closed" : "open"]];
    }

    override short({ lidClosed }: LidSignal): string | null {
        return lidClosed === null ? null : `lid ${lidClosed ? "closed" : "open"}`;
    }
}

export const lid = definePowerDetector("lid", new LidDetector());
