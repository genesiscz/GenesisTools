import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { seatsFingerprint } from "@genesiscz/utils/meetings/seats";

const retired = "previous-microphone-occupancy";

function generatedSpeaker(item: MeetingItem) {
    return (
        (item.kind === "speaker-range" || (item.kind === "question" && item.about === "speaker")) &&
        !item.decision &&
        !item.decidedAt &&
        !item.rules.includes(MeetingRule.User) &&
        !item.rules.includes(MeetingRule.Agent)
    );
}

/** An unaccepted automatic guess for the previous seats must not participate in
 * scoring the new seats. Keep its address so Undo plus re-planning can reuse it. */
export class OccupancyDraft {
    private readonly key: string;
    private readonly all: MeetingItem[];
    private readonly scoped = new Set<string>();
    private readonly count: number;

    constructor(private readonly draft: MeetingRecord) {
        this.key = seatsFingerprint(draft.seats);
        this.all = draft.items;
        draft.items = this.all.filter((item) => {
            const scope = item.evidence?.automaticSeats;
            if (typeof scope !== "string" || !generatedSpeaker(item)) {
                return true;
            }
            // A later step can reactivate a retained item and replace its evidence, so finish() stamps it again.
            this.scoped.add(item.id);
            if (item.status === "rejected" && item.evidence?.retired === retired) {
                if (scope !== this.key) {
                    return false;
                }
                const { retired: _reason, ...evidence } = item.evidence;
                item.status = "suggested";
                item.evidence = evidence;
            }
            if (item.status !== "suggested") {
                return true;
            }
            if (scope === this.key) {
                return true;
            }
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired };
            return false;
        });
        this.count = draft.items.length;
    }

    /** Restore the original order expected by the compare-and-apply writer. */
    finish() {
        const current = this.draft.items;
        for (const [index, item] of current.entries()) {
            if (
                (index >= this.count || this.scoped.has(item.id)) &&
                item.status === "suggested" &&
                generatedSpeaker(item)
            ) {
                item.evidence = { ...item.evidence, automaticSeats: this.key };
            }
        }
        this.draft.items = [...this.all, ...current.slice(this.count)];
    }
}
