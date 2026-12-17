/** "2/3" beside a row, a card or a triage line: the ticked acceptance lines of an item; nothing without a task list. */
import type { ChecklistCount } from "@genesiscz/utils/work/checklist";
import { SquareCheck } from "lucide-react";

export function ChecksChip({ checks }: { checks?: ChecklistCount }) {
    if (checks === undefined || checks.total === 0) {
        return null;
    }

    const words = `Acceptance: ${checks.done} of ${checks.total} ticked`;
    return (
        <span
            className="work-count inline-flex shrink-0 items-center gap-0.5"
            title={words}
            aria-label={words}
            data-checks={`${checks.done}/${checks.total}`}
        >
            <SquareCheck aria-hidden="true" className="size-3" />
            {checks.done}/{checks.total}
        </span>
    );
}
