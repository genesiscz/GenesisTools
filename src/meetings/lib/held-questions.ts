import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { SuggestChanges } from "./suggest";

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

function isRange(item: MeetingItem): item is RangeItem {
    return item.kind === "speaker-range";
}

/** The same stretch, still open: only its guess may differ. */
function sameStretch(before: MeetingItem, after: MeetingItem): boolean {
    return (
        isRange(before) &&
        isRange(after) &&
        before.status === after.status &&
        before.label === after.label &&
        before.fromSec === after.fromSec &&
        before.toSec === after.toSec
    );
}

/**
 * The plan of a run without its changes to the open questions, for a run that ends while a person may look at one of
 * them (ADR 0119). A question keeps its text, its choices and its clip, and it stays open. The clip follows from the
 * lines it decides, so these keep their stretch and stay open too, and only their guess changes. What the run made to
 * stand in the place of a kept stretch or question is left out. The next run plans all of it again. `held` counts the
 * questions the run would have changed.
 */
export function holdOpenQuestions(
    record: Pick<MeetingRecord, "items">,
    changes: SuggestChanges
): { changes: SuggestChanges; held: number } {
    const open = record.items.filter((item) => item.kind === "question" && item.status === "suggested");
    const questions = new Set(open.map((item) => item.id));
    const decided = new Set(open.flatMap((item) => (item.kind === "question" ? item.decides : [])));
    const keptRanges: RangeItem[] = [];
    const held: MeetingItem[] = [];
    const updated = changes.updated.filter(({ id, before, after }) => {
        if (questions.has(id)) {
            held.push(before);
            return false;
        }

        if (decided.has(id) && isRange(before) && !sameStretch(before, after)) {
            keptRanges.push(before);
            return false;
        }

        return true;
    });
    const replaced = new Set(
        changes.fresh.flatMap((item) =>
            isRange(item) &&
            keptRanges.some(
                (kept) => kept.label === item.label && kept.fromSec <= item.fromSec && item.toSec <= kept.toSec
            )
                ? [item.id]
                : []
        )
    );
    const askedAlready = (item: MeetingItem) =>
        item.kind === "question" &&
        (item.decides.some((id) => replaced.has(id)) ||
            held.some(
                (kept) =>
                    kept.kind === "question" &&
                    kept.about === item.about &&
                    kept.fromSec <= item.toSec &&
                    item.fromSec <= kept.toSec
            ));
    const fresh = changes.fresh.filter((item) => !replaced.has(item.id) && !askedAlready(item));
    return { changes: { ...changes, updated, fresh }, held: held.length };
}
