import { emptyBlank } from "../judge/blank";
import { madeInterview } from "../test-interview";
import { type View, viewFrom } from "../view";
import type { Run } from "./protocol";

/** The made interview as a window gets it, with what a model wrote into two of its blanks. */
export function madeView(): View & { run: Run | null } {
    const { notes, metered, ...made } = madeInterview();
    const third = metered[2].moment.id;
    const judge = {
        description: "The voice is higher here than in the other answers, and something is not remembered.",
        proofs: [{ id: third, why: "the middle of the pitch is 150 Hz, and 121 Hz in the other answers" }],
        against: [{ id: null, why: "A question about a time is harder than one about a place." }],
        confidence: 0.7,
        settles: "The same question asked again on another day.",
    };
    const judgement = {
        by: { kind: "model" as const, model: "made-model" },
        at: "2027-01-01T20:00:00.000Z",
        filled: {
            whole: {
                ...judge,
                description: "One answer stands apart from the other seven. The others are as usual for this speaker.",
                settles: null,
            },
            clues: [
                {
                    id: "pitch",
                    judge: {
                        ...emptyBlank(),
                        ...judge,
                        description: "Only one answer is far from the usual pitch of this speaker.",
                    },
                },
            ],
            moments: [{ id: third, judge }],
        },
        refused: [
            { place: `moment ${metered[0].moment.id}`, because: ['"nervous" judges a person or names a feeling'] },
        ],
        changed: [],
    };
    return {
        ...viewFrom({ ...made, metered, notes: { ...notes, judgements: [judgement] }, movie: "there", places: 320 }),
        run: null,
    };
}
