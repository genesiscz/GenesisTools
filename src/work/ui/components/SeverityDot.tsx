import { useLabelsDoc, useSeverityColors } from "@app/work/ui/components/LabelChip";
import { severityColorCss } from "@app/work/ui/lib/labels";
import type { Severity } from "@genesiscz/utils/work/model/vocab";

/** The dot in a severity's colour, before the head of its group; the calm colouring has none. */
export function SeverityDot({ severity }: { severity: Severity }) {
    const labels = useLabelsDoc();

    if (useSeverityColors() === "calm") {
        return null;
    }

    return (
        <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: severityColorCss(labels, severity) }}
        />
    );
}
