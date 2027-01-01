import { changeStreamerMemory, readStreamerMemory } from "../streamer-memory";
import { bare } from "../swears";
import { changeTaste, readTaste, type TasteScope } from "../taste";

/** The words that a person judged himself, under these names in the memory of a streamer and in the taste for all. */
const ALWAYS = "swear";
const NEVER = "no-swear";
/** The newest ones stay. */
const MOST = 300;

type Words = Readonly<Record<string, readonly string[]>>;

const both = (words: Words) => ({ always: words[ALWAYS] ?? [], never: words[NEVER] ?? [] });

/** What holds for a clip of this streamer: his own list goes before the one for all. */
export function ownSwears(streamer: string | null): { always: string[]; never: string[] } {
    const all = both(readTaste().words);
    const own = both(streamer ? readStreamerMemory(streamer).words : {});
    const has = (list: readonly string[], word: string) => list.some((item) => bare(item) === bare(word));
    return {
        always: [...own.always, ...all.always.filter((word) => !has(own.never, word))],
        never: [...own.never, ...all.never.filter((word) => !has(own.always, word))],
    };
}

/** "This is no rude word for him", "always hide this word", and null: the lists decide again. */
export function judgeWord(word: string, rude: boolean | null, target: TasteScope): void {
    const text = bare(word);

    if (!text) {
        throw new Error("There is no word to remember");
    }

    const judged = (words: Record<string, string[]>): Record<string, string[]> => {
        const without = (name: string) => (words[name] ?? []).filter((item) => bare(item) !== text);
        const always = [...without(ALWAYS), ...(rude === true ? [text] : [])].slice(-MOST);
        const never = [...without(NEVER), ...(rude === false ? [text] : [])].slice(-MOST);
        const { [ALWAYS]: _always, [NEVER]: _never, ...others } = words;
        return {
            ...others,
            ...(always.length > 0 ? { [ALWAYS]: always } : {}),
            ...(never.length > 0 ? { [NEVER]: never } : {}),
        };
    };

    if (target.scope === "streamer") {
        changeStreamerMemory(target.streamer, ({ words }) => ({ words: judged(words) }));
        return;
    }

    changeTaste(({ words }) => ({ words: judged(words) }));
}
