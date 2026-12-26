import type { MeetingItem } from "@genesiscz/utils/meetings/record";

/** `evidence.retired` of a question about a whole voice that is gone, named, or has no open line left. */
export const VOICE_SETTLED = "voice-names";
/** `evidence.retired` of a question that a run closed, to ask again only what still needs an answer. */
export const ASKED_AFRESH = "asked-afresh";
/** `evidence.retired` of a question whose lines are no longer in the transcript. */
export const LINES_GONE = "lines-gone";

/** The reasons for which a run itself closed a question. Nobody answered it, so the same question may open again. */
const REOPENS: ReadonlySet<unknown> = new Set([VOICE_SETTLED, ASKED_AFRESH, LINES_GONE]);

/** Whether a run closed this question by itself and nobody decided it: a run that finds it again opens it again. */
export function closedByRun(item: MeetingItem): boolean {
    return (
        item.kind === "question" &&
        item.status === "rejected" &&
        !item.decision &&
        !item.decidedAt &&
        REOPENS.has(item.evidence?.retired)
    );
}
