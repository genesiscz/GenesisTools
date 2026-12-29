import type { ClipState } from "../clip-state";
import { changeStreamerMemory, type StreamerMemory } from "../streamer-memory";
import { bare } from "../swears";
import type { RudeWord } from "./rude-words";

/**
 * What he turns over again and again. After the same word in three clips the page offers once to remember it: "this is no
 * rude word for him", or "always hide this word".
 */

const CLIPS = 3;
const MOST_WORDS = 200;

type Turned = StreamerMemory["turned"];
/** What the level says without a hand, so a click back to it teaches nothing. */
type Taught = Pick<RudeWord, "text" | "level" | "wanted" | "kind">;

/** Remembers in which clips a word was turned over. `hidden` null: he gave it back to the level. */
export function noteTurned(state: ClipState, words: readonly Taught[], hidden: boolean | null): void {
    const { clip } = state;
    const said = words.filter(({ kind, text }) => kind === "word" && bare(text));

    if (!clip?.streamer || said.length === 0) {
        return;
    }

    changeStreamerMemory(clip.streamer, ({ turned }) => {
        const next: Turned = { ...turned };

        for (const word of said) {
            const key = bare(word.text);
            const known = next[key] ?? { heard: [], hidden: [] };
            const others = {
                ...known,
                heard: known.heard.filter((id) => id !== clip.id),
                hidden: known.hidden.filter((id) => id !== clip.id),
            };
            const isNews = hidden !== null && hidden !== (word.level !== null && word.wanted);
            next[key] = isNews
                ? {
                      ...others,
                      ...(hidden ? { hidden: [...others.hidden, clip.id] } : { heard: [...others.heard, clip.id] }),
                  }
                : others;
        }

        const kept = Object.entries(next).filter(([, row]) => row.asked || row.heard.length + row.hidden.length > 0);
        return { turned: Object.fromEntries(kept.slice(-MOST_WORDS)) };
    });
}

export interface WordOffer {
    /** The word as it is said in this clip. */
    text: string;
    /** True: hide it always. False: it is no rude word for him. */
    rude: boolean;
    say: string;
}

/** The one offer of this clip, or null: a word of it that he turned over in three clips, and that nobody asked about yet. */
export function offerFor({ input }: Pick<ClipState, "input">, words: readonly RudeWord[]): WordOffer | null {
    const turned = input.context.streamer?.turned ?? {};

    for (const { kind, text } of words) {
        const row = kind === "word" ? turned[bare(text)] : undefined;

        if (!row || row.asked) {
            continue;
        }

        if (row.heard.length >= CLIPS) {
            const say = `You let “${text}” be heard in ${row.heard.length} clips. Let it always be heard?`;
            return { text, rude: false, say };
        }

        if (row.hidden.length >= CLIPS) {
            return { text, rude: true, say: `You hid “${text}” in ${row.hidden.length} clips. Always hide it?` };
        }
    }

    return null;
}

/** He answered, whatever he said, so nobody asks about this word again. */
export function noteAsked(streamer: string, text: string): void {
    const key = bare(text);
    changeStreamerMemory(streamer, ({ turned }) => ({
        turned: { ...turned, [key]: { ...(turned[key] ?? { heard: [], hidden: [] }), asked: true } },
    }));
}
