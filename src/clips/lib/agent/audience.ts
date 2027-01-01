import { listSets } from "../audience/sets";
import { shownAudience } from "../audience/shown";
import { type AudienceWish, planWish } from "../audience/wish";
import { openClip } from "../clip-state";
import type { TuningChange } from "./tuning";

/** Who may watch a clip, as an agent reads it: short, with a word for each value. */
export async function audienceIs(movie: string) {
    const { level, levels, words, say, openSay, mix } = shownAudience(await openClip(movie));
    return {
        level,
        say: openSay ? `${say} ${openSay} audience({ level: "${level}" }) does it.` : say,
        levels: levels.map(({ id, say: does }) => ({ id, say: does })),
        words: words.map((word) => ({
            id: word.id,
            at: Math.round(word.fromSec * 100) / 100,
            says: word.kind === "scream" ? "(a scream)" : word.text || "(not written down)",
            now: word.hidden ? (word.kind === "scream" ? "softer" : "hidden") : "heard",
            by: word.by === "hand" ? "a person" : "the level",
            ...(word.mix ? { how: `${word.mix.sound}, ${word.mix.letters}, ${word.mix.picture}` } : {}),
        })),
        mix: `${mix.sound}, ${mix.letters}, ${mix.picture}`,
        mixes: listSets().map(({ id }) => id),
    };
}

export const audienceChange = (wish: AudienceWish): TuningChange => ({
    did: Object.entries(wish)
        .map(([part, value]) => `${part} ${Array.isArray(value) ? value.join(", ") : String(value)}`)
        .join(", "),
    plan: (state) => planWish(state, wish),
});
