import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import type { Clip } from "../clip";
import { commit, openClip, type Plan } from "../clip-state";
import { decidedNow, isLayout } from "../director";
import type { Proposal } from "../proposals";
import { setStage } from "../stage";
import { inFace } from "./face-steps";

const wordsOf = ({ ops }: Proposal) => ops.flatMap((op) => (op.op === "text" ? [op.text] : [])).join("\n");

/**
 * After a correction of the words: the texts of the effects that a person has on a canvas of his own. Everything that the
 * director lays out has the new words already, because it is worked out anew, and what he typed himself stays.
 */
export function renewWords(clip: Clip, format: FrameFormat): Promise<void> {
    return inFace(clip, format, async (movie) => {
        const state = await openClip(movie);
        const { proposals } = state.file;
        const mine = proposals.filter(
            (item) =>
                item.state === "accepted" &&
                !item.apart &&
                !item.changedInEditor &&
                !isLayout(item.effect) &&
                wordsOf(item) !== ""
        );
        const input = { ...state.input, refresh: new Set(mine.map(({ id }) => id)) };
        const fresh = new Map(decidedNow(setStage(input), input).map((item) => [item.id, item]));
        const changed = mine.flatMap((old) => {
            const next = fresh.get(old.id);
            return next && wordsOf(next) !== wordsOf(old) ? [{ old, next }] : [];
        });

        if (changed.length === 0) {
            return;
        }

        const plan: Plan = {
            remove: changed.map(({ old }) => old),
            add: changed.map(({ next }) => next),
            file: {
                ...state.file,
                proposals: proposals.map((item) => changed.find(({ old }) => old === item)?.next ?? item),
            },
            say: "The corrected words",
        };
        await commit(state, plan);
    });
}
