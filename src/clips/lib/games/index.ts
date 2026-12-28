import { type Category, GameWordSignal } from "../signals/game-word";
import type { ClipSignal } from "../signals/types";
import { gameData } from "./data";
import gta6 from "./gta6/data.json";
import justTalking from "./just-talking/data.json";
import leagueOfLegends from "./league-of-legends/data.json";
import { ClipGamePack, type GameEventUse } from "./pack";

/** Every game, by the name of its folder. */
const GAMES = { gta6, "league-of-legends": leagueOfLegends, "just-talking": justTalking } as const;

export type GameId = keyof typeof GAMES;

/** Read at each call, so a change of the own data of a game counts without a restart. */
export function gamePacks(): ClipGamePack[] {
    return Object.entries(GAMES).map(([id, base]) => new ClipGamePack(id, gameData(id, base)));
}

export function packOfCategory(category: string, packs: readonly ClipGamePack[] = gamePacks()): ClipGamePack | null {
    return packs.find((pack) => pack.isCategory(category)) ?? null;
}

export function gameEventUse(signalId: string, packs: readonly ClipGamePack[] = gamePacks()): GameEventUse | null {
    for (const pack of packs) {
        const use = pack.use(signalId);

        if (use) {
            return use;
        }
    }

    return null;
}

/** A category of a recording with when it was on; `null` times mean the whole of it. */
export type Chapter = Category;

/**
 * The signals of the games of a recording. The category decides; without one (null) every game is asked, and the words
 * on the screen show which it is.
 */
export function gameSignals(
    chapters: readonly Chapter[] | null,
    packs: readonly ClipGamePack[] = gamePacks()
): ClipSignal[] {
    if (!chapters) {
        return packs.flatMap((pack) => pack.signalsDuring(null));
    }

    const own = packs.flatMap((pack) => {
        const stretches = chapters.filter(({ category }) => pack.isCategory(category));
        return stretches.length > 0 ? pack.signalsDuring(stretches) : [];
    });
    return [new GameWordSignal(chapters), ...own];
}
