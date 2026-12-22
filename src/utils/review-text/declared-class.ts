export type ReviewSeverity = "high" | "medium" | "low";

/** How a review comment is classified: what its reviewer declared, or the word heuristic when it declares nothing. */
export interface ReviewCommentClass {
    severity: ReviewSeverity;
    /** The declared category, lower-cased ("security", "quality", "functional correctness"); null when none is declared. */
    category: string | null;
}

/**
 * Severity labels that reviewers declare, mapped to the three-level scale. Critical, Major and High are three names of
 * one level: every rule about one of them is about all three. This table is the only place that says so. The colours
 * match too (🟠 Major = 🟠 High, 🟡 Minor = 🟡 Medium, 🔵 Trivial = 🔵 Low).
 */
const DECLARED_SEVERITY = new Map<string, ReviewSeverity>([
    ["critical", "high"],
    ["high", "high"],
    ["major", "high"],
    ["medium", "medium"],
    ["minor", "medium"],
    ["low", "low"],
    ["trivial", "low"],
    ["info", "low"],
]);

/** The words for the top level: "critical", "high" and "major". */
export const HIGH_SEVERITY_LABELS: readonly string[] = [...DECLARED_SEVERITY].flatMap(([label, severity]) =>
    severity === "high" ? [label] : []
);

/** True for a word reviewers use as a severity, such as "major". */
export function isSeverityLabel(word: string): boolean {
    return DECLARED_SEVERITY.has(word.toLowerCase());
}

const SEVERITY_BADGE = /!\[(critical|high|medium|low)\]/i;
const HTML_COMMENT_LINE = /^<!--.*-->$/;
const HEADER_SEPARATOR = /[|·•]/;
const HEADER_DECORATION = /<[^>]*>|[*_`]|\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu;
/** The mark a reviewer puts on its severity label: an icon, bold or italic (Markdown or HTML), or an HTML picture. */
const MARKED_PART = /^\s*(?:\p{Extended_Pictographic}|[*_]|<(?:picture|img|strong|b|em|i)\b)/u;
const CONFIDENCE_PART = /^\(?confidence\s*:?\s*\d+\s*\/\s*100\)?$/i;

/**
 * Reads the header line a review bot puts first. eve writes "🧹 Quality | 🟡 Medium · confidence 98/100"; CodeRabbit
 * writes "**<picture>…</picture> Major** · **Functional Correctness** · **Quick win**" under an HTML comment line, or
 * the older "_⚠️ Potential issue_ | _🟠 Major_". A header is a line of two or more parts of which exactly one is a
 * severity label; the category is the first other part that is not the confidence. A line with no mark on that label
 * and no confidence is prose ("Low | latency fix") unless it is `category | severity` with a one-word category.
 */
function parseDeclaredHeader(body: string): ReviewCommentClass | null {
    const firstLine = body
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line !== "" && !HTML_COMMENT_LINE.test(line));
    if (!firstLine) {
        return null;
    }

    const rawParts = firstLine.split(HEADER_SEPARATOR);
    const parts = rawParts
        .map((part) => part.replace(HEADER_DECORATION, "").trim().replace(/\s+/g, " "))
        .filter((part) => part !== "");
    const declared = parts.flatMap((part) => {
        const severity = DECLARED_SEVERITY.get(part.toLowerCase());
        return severity ? [{ part, severity }] : [];
    });
    if (parts.length < 2 || declared.length !== 1) {
        return null;
    }

    const [{ part: label, severity }] = declared;
    const isHeader =
        rawParts.some(
            (part) =>
                MARKED_PART.test(part) && part.replace(HEADER_DECORATION, "").trim().replace(/\s+/g, " ") === label
        ) ||
        parts.some((part) => CONFIDENCE_PART.test(part)) ||
        (parts.length === 2 && parts[1] === label && !parts[0].includes(" "));

    if (!isHeader) {
        return null;
    }

    const category = parts.find((part) => part !== label && !CONFIDENCE_PART.test(part));
    return { severity, category: category ? category.toLowerCase() : null };
}

/** What a review comment declares about itself (a bot's header line, or a `![medium](…)` badge); null when it declares nothing. */
export function declaredReviewClass(body: string): ReviewCommentClass | null {
    const header = parseDeclaredHeader(body);
    if (header) {
        return header;
    }

    const badge = body.match(SEVERITY_BADGE);
    const badgeSeverity = badge ? DECLARED_SEVERITY.get(badge[1].toLowerCase()) : undefined;
    return badgeSeverity ? { severity: badgeSeverity, category: null } : null;
}
