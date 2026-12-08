import { useCallback, useEffect, useState } from "react";
import { FIRST_LOOK_MS, parseSeen, SEEN_KEY, type SeenCursor } from "./activity-model";

/**
 * The last look of this browser (M2-10, M3-8): kept in localStorage, so a second browser has its own. A server cursor
 * per owner needs a saved key beyond the interface freeze, which is the owner's decision.
 */
export function useSeenCursor(): {
    cursor: SeenCursor | undefined;
    /** What the digest counts from: the stored seq, or the last day when there is none. */
    since: number | string | undefined;
    markSeen: (head: number) => void;
} {
    const [cursor, setCursor] = useState<SeenCursor | undefined>(undefined);
    const [loaded, setLoaded] = useState(false);
    const [firstLook] = useState(() => new Date(Date.now() - FIRST_LOOK_MS).toISOString());

    useEffect(() => {
        try {
            setCursor(parseSeen(localStorage.getItem(SEEN_KEY)));
        } catch (error) {
            console.debug("[work] the last look is not readable", error);
        }

        setLoaded(true);
    }, []);

    const markSeen = useCallback((head: number) => {
        const next: SeenCursor = { seq: head, ts: new Date().toISOString() };
        setCursor(next);

        try {
            localStorage.setItem(SEEN_KEY, `{"seq":${next.seq},"ts":"${next.ts}"}`);
        } catch (error) {
            console.debug("[work] the last look was not kept", error);
        }
    }, []);

    return { cursor, since: !loaded ? undefined : (cursor?.seq ?? firstLook), markSeen };
}
