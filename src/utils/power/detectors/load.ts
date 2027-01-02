import type { SignalRead } from "@genesiscz/utils/macos/power";
import { type MachineLoad, readLoad } from "@genesiscz/utils/system/load";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";

const shape = { loadPerCore: z.number().min(0).optional() };

/** How much work waits for a processor core, as one number for every Mac: the load average for each core. */
class LoadDetector extends PowerDetector<MachineLoad, typeof shape> {
    readonly label = "Load";
    readonly assume: DetectorAssume<MachineLoad, typeof shape> = {
        shape,
        words: [
            {
                help: "load=<per core>",
                parse: (word, value) =>
                    word === "load" && value && /^\d+(\.\d+)?$/.test(value) ? { loadPerCore: Number(value) } : null,
            },
        ],
        lay({ loadPerCore }, real) {
            if (loadPerCore === undefined) {
                return null;
            }

            const cores = real?.cores ?? readLoad().cores;
            const load = loadPerCore * cores;
            return { one: load, five: load, fifteen: load, cores, perCore: loadPerCore };
        },
    };

    async read(): Promise<SignalRead<MachineLoad>> {
        if (process.platform === "win32") {
            return { ok: false, reason: "Windows has no load average" };
        }

        return { ok: true, value: readLoad() };
    }

    rows({ one, cores, perCore }: MachineLoad): StatusRow[] {
        return [["Load", `${perCore.toFixed(1)} per core (${one.toFixed(1)} on ${cores} cores)`]];
    }
}

export const load = definePowerDetector("load", new LoadDetector());
