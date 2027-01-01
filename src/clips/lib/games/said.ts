import { type FactOf, type FactsFile, factsOf } from "../facts";
import { isWritten } from "../screen-words";
import { OVER_WORDS } from "../signals/game-word";
import { gamePacks } from "./index";

/** "DRE'QUAN DIED.", "MISSION FAILED", "KONEC HRY": a game writes the end of something in capitals and few words. */
const ENDED =
    /(?:^|[^\p{L}])(?:DIED|DEAD|KILLED|FAILED|WASTED|BUSTED|DEFEATED|ELIMINATED|GAME OVER|ZEM[RŘ]EL|KONEC HRY|PROHRA|V[IÍ]T[EĚ]ZSTV[IÍ])(?:$|[^\p{L}])/u;
const MOST_WORDS = 5;

/** What the game itself said happened, as its own signal: "gta6-died", "league-of-legends-pentakill". */
export function gameSignalsIn(facts: FactsFile): FactOf<"signal">[] {
    const packs = gamePacks();
    return factsOf(facts, "signal").filter((fact) => packs.some((pack) => fact.id.startsWith(`${pack.id}-`)));
}

/** The ones of them that say how something ended. A spree or a turret goes on; it ends nothing. */
function endSignalsIn(facts: FactsFile): FactOf<"signal">[] {
    const ids = new Set(
        gamePacks().flatMap(({ id, data }) => data.events.filter((event) => event.ends).map((e) => `${id}-${e.id}`))
    );
    return factsOf(facts, "signal").filter((fact) => ids.has(fact.id));
}

export interface GameEnd {
    fromSec: number;
    toSec: number;
}

/** The stretches in which the game says how it ended: its own signal, or a line, and the picture that carries it. */
export function gameEnds(facts: FactsFile): GameEnd[] {
    const isOver = gameWordReader();
    const said = [
        ...endSignalsIn(facts).map(({ fromSec, toSec }) => ({ fromSec, toSec })),
        ...factsOf(facts, "screen-text")
            .filter((line) => isOver(line.text))
            .map((line) => ({ fromSec: line.atSec, toSec: (line.toSec ?? line.atSec) + 1 })),
    ];
    // Huge letters are drawn and not written, so the small line below them is often read later than they stand there.
    return said
        .map(({ fromSec, toSec }) => {
            const drawn = factsOf(facts, "banner").filter((item) => item.fromSec <= toSec && item.toSec >= fromSec);
            return { fromSec: Math.min(fromSec, ...drawn.map((item) => item.fromSec)), toSec };
        })
        .sort((a, b) => a.fromSec - b.fromSec);
}

/** Tells a line of the game that says how something ended from everything else that stands on a screen. */
export function gameWordReader(): (line: string) => boolean {
    const known = gamePacks().flatMap(({ data }) =>
        data.events
            .filter((event) => event.ends)
            .flatMap((event) =>
                Object.values(event.texts)
                    .flat()
                    .map((word) => (typeof word === "string" ? word : new RegExp(word.pattern, "iu")))
            )
    );
    return (line) => {
        const text = line.trim();
        const isShort = text.split(/\s+/).length <= MOST_WORDS;
        const isShouted = text === text.toLocaleUpperCase() && /\p{L}{3}/u.test(text);
        return (
            isShort &&
            ((isShouted && ENDED.test(text)) ||
                OVER_WORDS.some((word) => isWritten(text, word.text)) ||
                known.some((word) => (typeof word === "string" ? isWritten(text, word) : word.test(text))))
        );
    };
}
