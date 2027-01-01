import { openingCues, plainWords, readCues } from "@genesiscz/utils/ai/cues/read";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import type { SpokenWord } from "@genesiscz/utils/ai/types";
import { spelled } from "./spelling";
import type { StudioScene } from "./types";

type Said = Pick<StudioScene, "say" | "sayAs">;

/** What the voice gets, with its cues: "[whisper] pět set tun". Digits stay in the captions. */
export const voiceText = ({ say, sayAs }: Said) => sayAs ?? say;
/** The words that somebody hears. A cue is none of them. */
export const spokenForm = (scene: Said) => plainWords(voiceText(scene));

/**
 * Cues that somebody wrote into the captions go to the voice, so nobody reads "[whisper]" in a video. When the voice has
 * words of its own, they get the cues that the captions begin with. The place of a later one is known to the writer only.
 */
export function withCuesApart<Scene extends Said>(scene: Scene): Scene {
    const say = plainWords(scene.say);

    if (say === scene.say) {
        return scene;
    }

    if (!scene.sayAs) {
        return { ...scene, say, sayAs: scene.say };
    }

    const { cues } = readCues(scene.sayAs);

    if (readCues(scene.say).cues.every((cue) => cues.includes(cue))) {
        return { ...scene, say };
    }

    const opening = openingCues(scene.say);

    if (!readCues(scene.say.slice(opening.length)).isPlain) {
        throw new Error(
            `"${scene.say}" has a cue behind its first word, and its voice has words of its own in sayAs. Write the cue there, at its place`
        );
    }

    return { ...scene, say, sayAs: `${opening.trim()} ${scene.sayAs}` };
}

/** The name of the words that a recording speaks. */
export const wordsKey = (say: string): string => hashOf(spelled(say)).slice(0, 16);

/** Where the sound of a sentence comes from. A recording of other words is never played under new captions. */
export function voiceNeed(
    scene: Pick<StudioScene, "say" | "sayAs" | "spoken">
): { is: "own"; path: string; sha: string } | { is: "own-is-old" } | { is: "order"; prompt: string } {
    const { spoken } = scene;

    if (spoken) {
        return spoken.of === wordsKey(scene.say)
            ? { is: "own", path: spoken.path, sha: spoken.sha }
            : { is: "own-is-old" };
    }

    return { is: "order", prompt: voiceText(scene) };
}

/** What an engine may read wrongly (Piper says "té" for "t"): digits, formulas, units and signs. The writer puts them into words, so no normalizer is needed. */
export const unspoken = (text: string): string[] =>
    text.match(/\S*\d\S*|(?<![\p{L}\p{N}'’-])(?:[ckm]?m|[km]?g|t|km\/h|°C|%)(?![\p{L}\p{N}'’-])/gu) ?? [];

/** A number never stands alone at the end of a line: "500 tonnes", "100 million droplets". */
export function heldTogether(words: readonly SpokenWord[]): SpokenWord[] {
    const held: SpokenWord[] = [];

    for (const word of words) {
        const last = held.at(-1);
        const opens =
            last &&
            /(^|\s)[\d.,\s]*\d(\s(million|billion|thousand|tisíc|mili[oó]n\p{L}*|miliard\p{L}*))?$/iu.test(last.word);

        if (opens) {
            held[held.length - 1] = { ...last, word: `${last.word} ${word.word}`, end: word.end };
        } else {
            held.push({ ...word });
        }
    }

    return held;
}

/** When each written word begins, also inside a group that stands as one word in the captions. For the start of a shot. */
export function wordStarts(say: string, heard: readonly SpokenWord[]): number[] {
    return captionWords(say, heard).flatMap(({ word, start, end }) => {
        const count = word.split(" ").length;
        return Array.from({ length: count }, (_, index) => start + ((end - start) * index) / count);
    });
}

const wordOf = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/**
 * The written words with the exact times of the spoken ones. A word that is the same in both is a fixed point. What
 * stands between two of them ("500 t." for "pět set tun.") is one word, from the start of "pět" to the end of "tun.", so
 * no time in the transcript is a guess.
 */
export function captionWords(say: string, heard: readonly SpokenWord[]): SpokenWord[] {
    const written = say.split(/\s+/).filter(Boolean);
    let lead = "";
    const result: SpokenWord[] = [];
    let [at, next] = [0, 0];

    while (at < written.length) {
        let [skipWritten, skipHeard] = [written.length - at, heard.length - next];

        for (let step = 0; step < skipWritten + skipHeard; step++) {
            const found = Array.from({ length: step + 1 }, (_, index) => index).find(
                (index) =>
                    at + index < written.length &&
                    next + step - index < heard.length &&
                    wordOf(written[at + index] ?? "") === wordOf(heard[next + step - index]?.word ?? "")
            );

            if (found !== undefined) {
                [skipWritten, skipHeard] = [found, step - found];
                break;
            }
        }

        const [group, times] = [written.slice(at, at + skipWritten), heard.slice(next, next + skipHeard)];
        const [first, last, before] = [times[0], times.at(-1), result.at(-1)];

        if (group.length > 0 && first && last) {
            result.push({ word: group.join(" "), start: first.start, end: last.end });
        } else if (group.length > 0 && before) {
            // A dash that nobody hears belongs to the word before it.
            before.word = [before.word, ...group].join(" ");
        } else if (group.length > 0) {
            lead = `${group.join(" ")} `;
        }

        at += skipWritten;
        next += skipHeard;
        const same = heard[next];

        if (at < written.length && same) {
            result.push({ ...same, word: lead + (written[at] ?? same.word) });
            lead = "";
        }

        at += 1;
        next += 1;
    }

    return result;
}
