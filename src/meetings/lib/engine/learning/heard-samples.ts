import { isPersonActor, type MeetingStore } from "@genesiscz/utils/meetings/record";
import type { SampleId } from "@genesiscz/utils/meetings/voice-library";
import { DecisionJournal } from "../../decision-journal";

/**
 * The saved samples of one recording that a person heard, each with the person they named (`samples` of an `assign`
 * decision). The latest decision about a sample wins. An agent's decision and an undone one name nobody.
 */
export function heardSamples(store: MeetingStore, meeting: string): Map<SampleId, string> {
    return new Map(
        new DecisionJournal({ store })
            .read(meeting)
            .toReversed()
            .flatMap(({ action, actor, copiedFrom, revertedBy }) => {
                if (action.kind !== "assign" || !isPersonActor(actor.kind) || copiedFrom || revertedBy) {
                    return [];
                }

                const { person, samples } = action;
                return person === undefined ? [] : (samples ?? []).map((id) => [id, person] as const);
            })
    );
}
