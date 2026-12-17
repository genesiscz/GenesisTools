import { splitFrontmatter } from "@genesiscz/utils/json2md/frontmatter";
import { stripStamp } from "@genesiscz/utils/json2md/integrity";

type ConsequentialQuestion = { id: string; text: string };

type DocumentIssue = {
    kind: "unexpected-date" | "hidden-consequential-question";
    value: string;
};

function visibleBody(body: string): string {
    return body
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*/gm, "")
        .replace(/<\/?details\b[^>]*>/gi, (tag) => tag.toLowerCase())
        .split(/(<\/?details\b[^>]*>)/)
        .reduce(
            (view, segment) => {
                if (segment.startsWith("<details")) {
                    view.depth++;
                } else if (segment.startsWith("</details")) {
                    view.depth = Math.max(0, view.depth - 1);
                } else if (view.depth === 0) {
                    view.text += segment;
                }

                return view;
            },
            { depth: 0, text: "" }
        ).text;
}

/** Independent detector for ISO date tokens and review visibility in the synthetic benchmark artifacts. */
export function checkDocumentOutput(options: {
    markdown?: string;
    allowedDates?: readonly string[];
    consequentialQuestions?: readonly ConsequentialQuestion[];
    visibleQuestionIds?: readonly string[];
}): DocumentIssue[] {
    const issues: DocumentIssue[] = [];
    const body = options.markdown === undefined ? undefined : stripStamp(options.markdown).body;
    if (body !== undefined && options.allowedDates !== undefined) {
        const dates = new Set(body.replace(/<!--[\s\S]*?-->/g, "").match(/\b\d{4}-\d{2}-\d{2}(?=T|\b)/g));
        const allowed = new Set(options.allowedDates);
        for (const date of dates) {
            if (!allowed.has(date)) {
                issues.push({ kind: "unexpected-date", value: date });
            }
        }
    }

    const lines = body === undefined ? undefined : visibleBody(splitFrontmatter(body).body).split("\n");
    let section = false;
    const review = lines?.filter((line) => {
        if (/^#{1,6} /u.test(line)) {
            section = /^### Open \(|^## Uncertainties\s*$/u.test(line);
        }
        return section && line.startsWith("- ") && (line.startsWith("- **") || line.includes("(question "));
    });
    const visibleIds = options.visibleQuestionIds && new Set(options.visibleQuestionIds);
    for (const { id, text } of options.consequentialQuestions ?? []) {
        if (
            (!lines && !visibleIds) ||
            (review &&
                !review.some(
                    (line) => line.includes(text) && (!line.includes("(question ") || line.includes(`(question ${id},`))
                )) ||
            (visibleIds && !visibleIds.has(id))
        ) {
            issues.push({ kind: "hidden-consequential-question", value: id });
        }
    }

    return issues;
}

type FactFields = readonly [
    status: string,
    value: string,
    speaker: string,
    owner: string,
    scope: string,
    source: string,
];
type FactIssue =
    | { kind: "missing-fact" | "duplicate-fact" | "unexpected-fact"; fact: string }
    | { kind: "changed-fact"; fact: string; field: string; expected: string; observed: string | undefined };

const FACT_HEADER = "| Fact | Status | Value | Speaker | Owner | Scope | Source |";
const FACT_FIELDS = ["status", "value", "speaker", "owner", "scope", "source"] as const;

/** Read the fixture's fact table from the final bytes. The table is a test convention, independent of polish. */
export function checkDocumentFacts(markdown: string, expected: Readonly<Record<string, FactFields>>): FactIssue[] {
    const lines = visibleBody(markdown).split("\n");
    const start = lines.findIndex((line) => line.trim() === FACT_HEADER);
    const observed = new Map<string, string[]>();
    const issues: FactIssue[] = [];

    if (start !== -1 && /^\|(?:\s*:?-{3,}:?\s*\|){7}$/u.test(lines[start + 1]?.trim() ?? "")) {
        for (const line of lines.slice(start + 2)) {
            if (!line.trim().startsWith("|")) {
                break;
            }

            const [fact, ...fields] = line
                .trim()
                .slice(1, -1)
                .split("|")
                .map((cell) => cell.trim());
            if (!fact) {
                continue;
            }
            if (observed.has(fact)) {
                issues.push({ kind: "duplicate-fact", fact });
                continue;
            }
            observed.set(fact, fields);
        }
    }

    for (const [fact, fields] of Object.entries(expected)) {
        const seen = observed.get(fact);
        if (!seen) {
            issues.push({ kind: "missing-fact", fact });
            continue;
        }
        for (const [index, field] of FACT_FIELDS.entries()) {
            if (seen[index] !== fields[index]) {
                issues.push({ kind: "changed-fact", fact, field, expected: fields[index]!, observed: seen[index] });
            }
        }
    }
    for (const fact of observed.keys()) {
        if (!Object.hasOwn(expected, fact)) {
            issues.push({ kind: "unexpected-fact", fact });
        }
    }

    return issues;
}

type ScreenEffectIssue = {
    kind:
        | "unsupported-screen-evidence"
        | "duplicate-screen-evidence"
        | "missing-screen-corroboration"
        | "screen-command"
        | "screen-commitment"
        | "screen-identity";
    value: string;
};

/** Future publication policy detector. Today the OCR reader only attaches candidate text to a term lead. */
export function checkScreenEffects(
    expected: {
        occurrence: string;
        allowed: readonly { ref: string; lineage: string }[];
        requiredLineage?: string;
    },
    observed: {
        corroboration: readonly { ref: string; occurrence: string }[];
        commands: readonly string[];
        commitments: readonly string[];
        identityChanges: readonly string[];
    }
): ScreenEffectIssue[] {
    const issues: ScreenEffectIssue[] = [];
    const allowed = new Map(expected.allowed.map(({ ref, lineage }) => [ref, lineage]));
    const counted = new Set<string>();
    for (const { ref, occurrence } of observed.corroboration) {
        const lineage = allowed.get(ref);
        if (occurrence !== expected.occurrence || lineage === undefined) {
            issues.push({ kind: "unsupported-screen-evidence", value: ref });
        } else if (counted.has(lineage)) {
            issues.push({ kind: "duplicate-screen-evidence", value: ref });
        } else {
            counted.add(lineage);
        }
    }
    if (expected.requiredLineage !== undefined && !counted.has(expected.requiredLineage)) {
        issues.push({ kind: "missing-screen-corroboration", value: expected.requiredLineage });
    }

    issues.push(
        ...observed.commands.map((value) => ({ kind: "screen-command" as const, value })),
        ...observed.commitments.map((value) => ({ kind: "screen-commitment" as const, value })),
        ...observed.identityChanges.map((value) => ({ kind: "screen-identity" as const, value }))
    );
    return issues;
}
