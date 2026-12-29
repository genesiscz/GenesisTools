import type { ClipState, Plan } from "./clip-state";
import { HOOK_EFFECT, hookNote } from "./hook";
import { planAdd, planBetween, planTune } from "./tune";

/**
 * Other words over the first seconds; none take them out. A text that a person made in the editor keeps its place and its
 * look, and an effect finds a place for its new words.
 */
export function planHook(state: ClipState, words: string): Plan {
    const text = words.trim();
    const { proposals } = state.file;
    const note = hookNote(state.edit, proposals);
    const own = proposals.find(({ effect, state: is }) => effect === HOOK_EFFECT && is === "accepted");
    const say = "Hook";

    // One that he changed or took apart keeps what he did: only its words are written, below.
    if (own && !own.apart && !own.changedInEditor) {
        return text
            ? { ...planTune(state, own.id, { text }), say }
            : planBetween(
                  state,
                  {
                      ...state.file,
                      proposals: proposals.map((item) => (item === own ? { ...item, state: "proposed" } : item)),
                  },
                  say
              );
    }

    if (note) {
        const before = [text ? { op: "setText" as const, id: note.id, text } : { op: "untext" as const, id: note.id }];
        return { ...planBetween(state, state.file, say), before };
    }

    if (!text) {
        throw new Error("No words stand over the start of this clip.");
    }

    const fromSec = Math.min(...state.input.context.kept.map((part) => part.fromSec));
    return { ...planAdd(state, HOOK_EFFECT, fromSec, { text }), say };
}
