import { type PowerModeSignal, readPowerModeSignal } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";

const shape = { lowPowerMode: z.boolean().optional() };

/** Low Power Mode, automatic or high power, as System Settings shows it. */
class PowerModeDetector extends PowerDetector<PowerModeSignal, typeof shape> {
    readonly label = "Power mode";
    readonly assume: DetectorAssume<PowerModeSignal, typeof shape> = {
        shape,
        words: [
            {
                help: "low-power",
                parse: (word, value) => (word === "low-power" && value === undefined ? { lowPowerMode: true } : null),
            },
        ],
        lay: ({ lowPowerMode }) => (lowPowerMode === undefined ? null : { mode: lowPowerMode ? "low" : "automatic" }),
    };

    read() {
        return readPowerModeSignal();
    }

    rows({ mode }: PowerModeSignal): StatusRow[] {
        return [["Power mode", mode ?? "unknown"]];
    }

    override short({ mode }: PowerModeSignal): string | null {
        return mode === null ? null : `mode ${mode}`;
    }
}

export const powerMode = definePowerDetector("powerMode", new PowerModeDetector());
