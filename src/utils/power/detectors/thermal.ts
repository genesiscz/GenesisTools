import { readThermalSignal, type ThermalSignal } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";

const shape = { hot: z.boolean().optional() };

/** How hot the Mac is, and if macOS limits the processor for it. */
class ThermalDetector extends PowerDetector<ThermalSignal, typeof shape> {
    readonly label = "Thermal";
    readonly assume: DetectorAssume<ThermalSignal, typeof shape> = {
        shape,
        words: [
            { help: "hot", parse: (word, value) => (word === "hot" && value === undefined ? { hot: true } : null) },
        ],
        lay({ hot }) {
            if (hot === undefined) {
                return null;
            }

            return { level: hot ? "assumed" : "nominal", cpuSpeedLimit: null, nominal: !hot };
        },
    };

    read() {
        return readThermalSignal();
    }

    rows({ nominal, level, cpuSpeedLimit }: ThermalSignal): StatusRow[] {
        const limit = cpuSpeedLimit === null ? "" : ` (CPU limit ${cpuSpeedLimit}%)`;
        return [["Thermal", `${nominal ? "nominal" : level}${limit}`]];
    }

    override short({ nominal, level }: ThermalSignal): string {
        return `thermal ${nominal ? "nominal" : level}`;
    }
}

export const thermal = definePowerDetector("thermal", new ThermalDetector());
