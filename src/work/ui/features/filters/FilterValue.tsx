/**
 * The value of a filter chip as every other face draws it: a type, a severity or a project as its label, in the look
 * Settings > Labels gives it (w_r87d4sl5). The grid's filter bar, the lists beside the calendar and the saved views draw
 * their chips with it, so a changed look reaches the chips at once.
 */
import { LabelChip } from "@app/work/ui/components/LabelChip";
import type { FilterValueFace } from "@app/work/ui/features/filters/filters";
import type { FilterChip } from "@ui/arc/filter-toolbar/filter-toolbar";

export function FilterValue({ faces }: { faces: readonly FilterValueFace[] }) {
    return (
        <span
            className="inline-flex min-w-0 max-w-full items-center gap-1 align-middle font-normal"
            data-filter-value=""
        >
            {faces.map((face) =>
                "kind" in face ? (
                    <LabelChip key={`${face.kind}:${face.value}`} kind={face.kind} value={face.value} />
                ) : (
                    <span key={face.words}>{face.words}</span>
                )
            )}
        </span>
    );
}

/** Chips for the Arc filter toolbar: a value with faces draws them, and its words stay the chip's accessible name. */
export function toolbarChips(
    chips: readonly { id: string; label: string; value: string; faces?: readonly FilterValueFace[] }[]
): FilterChip[] {
    return chips.map(({ id, label, value, faces }) =>
        faces === undefined ? { id, label, value } : { id, label, value, display: <FilterValue faces={faces} /> }
    );
}
