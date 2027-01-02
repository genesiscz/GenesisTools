import type { Clip } from "../clip";
import { openClip } from "../clip-state";
import { readFacts } from "../facts";
import { levelNamed } from "./levels";
import { rudeWordsOf } from "./rude-words";

/** Words that the level of the clip hides and that are heard all the same, in one sentence; nothing for what he let be heard. */
export async function stillHeard({ movie }: Pick<Clip, "movie">): Promise<string[]> {
    if (!readFacts(movie)) {
        return [];
    }

    const state = await openClip(movie);
    const heard = rudeWordsOf(state).filter((word) => word.kind === "word" && word.wanted && !word.hidden);
    const open = heard.filter((word) => word.by === "level").length;
    const { title } = levelNamed(state.look.audience);
    return open === 0
        ? []
        : [
              `${open} rude ${open === 1 ? "word is" : "words are"} heard, and “${title}” hides ${open === 1 ? "it" : "them"}.`,
          ];
}
