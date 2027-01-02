import { type KeepAwakeSignal, readKeepAwakeSignal } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";

const shape = { keepAwakeBy: z.array(z.string().min(1)).optional() };

/** The programs that stop the Mac from going to sleep. */
class KeepAwakeDetector extends PowerDetector<KeepAwakeSignal, typeof shape> {
    readonly label = "Keep awake";
    readonly assume: DetectorAssume<KeepAwakeSignal, typeof shape> = {
        shape,
        words: [
            {
                help: "keep-awake=<app|app>",
                parse: (word, value) =>
                    word === "keep-awake" && value
                        ? { keepAwakeBy: value.split("|").filter((app) => app.length > 0) }
                        : null,
            },
        ],
        lay({ keepAwakeBy }) {
            if (keepAwakeBy === undefined) {
                return null;
            }

            const owners = keepAwakeBy.map((name, index) => ({
                pid: index + 1,
                name,
                assertion: "PreventUserIdleSystemSleep",
                label: null,
                system: false,
            }));
            return { active: owners.length > 0, by: [...new Set(keepAwakeBy)], owners };
        },
    };

    read() {
        return readKeepAwakeSignal();
    }

    rows({ by, owners }: KeepAwakeSignal): StatusRow[] {
        const system = [...new Set(owners.filter((owner) => owner.system).map((owner) => owner.name))];
        const apps = by.length > 0 ? `by ${by.join(", ")}` : "no app";
        return [["Keep awake", `${apps}${system.length > 0 ? `; system: ${system.join(", ")}` : ""}`]];
    }

    override short({ by }: KeepAwakeSignal): string | null {
        return by.length > 0 ? `awake by ${by.join(", ")}` : null;
    }
}

export const keepAwake = definePowerDetector("keepAwake", new KeepAwakeDetector());
