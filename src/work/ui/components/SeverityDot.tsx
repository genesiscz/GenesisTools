import { severityFace, toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { Severity } from "@genesiscz/utils/work/model/vocab";

/** The dot in a severity's tone, before the head of its group. */
export function SeverityDot({ severity }: { severity: Severity }) {
    const tone = severityFace(severity)?.tone ?? "muted";

    return (
        <span
            aria-hidden="true"
            data-severity-dot={tone}
            className={cn("size-2 shrink-0 rounded-full bg-current", toneClass(tone))}
        />
    );
}
