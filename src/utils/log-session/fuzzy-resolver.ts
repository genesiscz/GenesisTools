import { fuzzyFind } from "@genesiscz/utils/string";

export interface FuzzyResolveOptions {
    toolHint?: string;
    startHint?: string;
}

export function formatSessionNotFound(query: string, candidates: string[], opts?: FuzzyResolveOptions): string {
    const available = candidates.length > 0 ? candidates.join(", ") : "(none)";
    const toolHint = opts?.toolHint ?? "tools";
    const startHint = opts?.startHint ?? `${toolHint} run --session <name>`;

    return `Session "${query}" not found. Available: ${available}\nTip: ${startHint}`;
}

export function fuzzyResolveSession(query: string, candidates: string[], opts?: FuzzyResolveOptions): string {
    if (candidates.includes(query)) {
        return query;
    }

    const match = fuzzyFind(query, candidates);
    if (match) {
        return match;
    }

    throw new Error(formatSessionNotFound(query, candidates, opts));
}
