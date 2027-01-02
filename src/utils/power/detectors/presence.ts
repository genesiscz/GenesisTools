import { formatDuration } from "@genesiscz/utils/format";
import { type DeskPresence, readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { z } from "zod";
import { type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";
import type { PowerSnapshot } from "../snapshot";

/** The presence of an empty chair: what `--assume away` means, and how a job that waited too long is decided. */
export const NOBODY_THERE = { idleSeconds: 86_400, locked: false } as const satisfies DeskPresence;

export function assumeNobodyThere(snapshot: PowerSnapshot): PowerSnapshot {
    return { ...snapshot, signals: { ...snapshot.signals, presence: { ok: true, value: NOBODY_THERE } } };
}

/** Somebody works at the Mac now, or nobody does. */
const shape = { inUse: z.boolean().optional() };

/** When the keyboard or the pointer was used last, and if the screen is locked. */
class PresenceDetector extends PowerDetector<DeskPresence, typeof shape> {
    readonly label = "In use";
    readonly assume: DetectorAssume<DeskPresence, typeof shape> = {
        shape,
        words: [
            {
                help: "in-use",
                parse: (word, value) => (word === "in-use" && value === undefined ? { inUse: true } : null),
            },
            {
                help: "away",
                parse: (word, value) => (word === "away" && value === undefined ? { inUse: false } : null),
            },
        ],
        lay({ inUse }) {
            if (inUse === undefined) {
                return null;
            }

            return inUse ? { idleSeconds: 0, locked: false } : NOBODY_THERE;
        },
    };

    /** Never a failed read: a Mac too busy to answer says null, and the rule then counts it as used. */
    async read() {
        return { ok: true as const, value: await readDeskPresence() };
    }

    rows({ idleSeconds, isAtLeast, locked }: DeskPresence): StatusRow[] {
        const last =
            idleSeconds === null
                ? "last input unknown"
                : `last input ${formatDuration(idleSeconds, "s", "hm-smart")} ago${isAtLeast ? " or earlier" : ""}`;
        return [["In use", locked === true ? "no, the screen is locked" : last]];
    }
}

export const presence = definePowerDetector("presence", new PresenceDetector());
