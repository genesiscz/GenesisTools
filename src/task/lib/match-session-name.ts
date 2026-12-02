export type SessionNameMatch =
    | { kind: "exact"; name: string }
    | { kind: "unique"; name: string }
    | { kind: "ambiguous"; names: string[] }
    | { kind: "none" };

/**
 * Finds the session a name asks for. An exact name always wins. Otherwise the names that contain
 * what was asked (ignoring case; a prefix is one kind of that) are the candidates, and one
 * candidate is only taken when no other name matches. Letters that merely appear in order do not
 * match: that loose rule answered a name that never started with another run's session.
 */
export function matchSessionName(asked: string, names: string[]): SessionNameMatch {
    if (names.includes(asked)) {
        return { kind: "exact", name: asked };
    }

    const needle = asked.toLowerCase();

    if (needle.length === 0) {
        return { kind: "none" };
    }

    const candidates = names.filter((name) => name.toLowerCase().includes(needle)).sort();

    if (candidates.length === 1) {
        return { kind: "unique", name: candidates[0] };
    }

    if (candidates.length > 1) {
        return { kind: "ambiguous", names: candidates };
    }

    return { kind: "none" };
}

export const MAX_LISTED_SESSION_CANDIDATES = 5;

export function formatSessionCandidates(names: string[]): string {
    const shown = names.slice(0, MAX_LISTED_SESSION_CANDIDATES).join(", ");
    const more = names.length - MAX_LISTED_SESSION_CANDIDATES;

    return more > 0 ? `${shown} (and ${more} more)` : shown;
}
