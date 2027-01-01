import { type Built, ClipEffect, refuse } from "../clip-effect";
import { defineFact } from "../conditions";
import { defineParams } from "../params";
import { SAFE_ZONE } from "../safe-zone";

const PARAMS = defineParams([
    {
        id: "zone",
        label: "The part that stays free for texts",
        kind: "box",
        of: "canvas",
        default: SAFE_ZONE,
        main: true,
    },
]);

/**
 * A switch and not a proposal: while it is on, no text of any effect is placed under the buttons of the apps
 * (safe-zone.ts). The director hands the zone to everything that asks place-text.ts for room.
 */
export class SafeZones extends ClipEffect<typeof PARAMS> {
    readonly id = "safe-zones";
    readonly title = "Safe zones";
    readonly about = "Keeps every added text clear of the buttons and captions of TikTok, Reels and Shorts.";
    readonly group = "guards";
    readonly guard = true;
    readonly params = PARAMS;
    readonly when = defineFact<never>({
        id: "always",
        phrase: "always, for every text that another effect writes",
        none: "it places the texts of the other effects and draws nothing itself",
        find: () => [],
    });

    build(): Built | ReturnType<typeof refuse> {
        return refuse("it places the texts of the other effects and draws nothing itself");
    }
}

export const safeZones = new SafeZones();
