import { useWorkSettings } from "@app/work/ui/lib/settings";
import { useCallback, useEffect, useState } from "react";
import { FIRST_LOOK_MS, parseSeen, SEEN_KEY, type SeenCursor } from "./activity-model";

/** The cursor this browser kept before the server did (M2-10): read once, as the source of the shared one. */
function localSeen(): SeenCursor | undefined {
    try {
        return parseSeen(localStorage.getItem(SEEN_KEY));
    } catch (error) {
        console.debug("[work] the last look is not readable", error);
        return undefined;
    }
}

/**
 * The last look (M2-10, M3-8), kept in "web.settings" (`changes.seen`) on the server, so every browser shares it. A
 * cursor that only this browser kept is written there once.
 */
export function useSeenCursor(): {
    cursor: SeenCursor | undefined;
    /** What the digest counts from: the stored seq, or the last day when there is none. */
    since: number | string | undefined;
    markSeen: (head: number) => void;
} {
    const handle = useWorkSettings();
    const [, write] = handle;
    const changes = handle.settings.changes;
    const [local] = useState(localSeen);
    const [firstLook] = useState(() => new Date(Date.now() - FIRST_LOOK_MS).toISOString());
    const cursor = changes.seen ?? local;

    useEffect(() => {
        if (handle.source === "server" && changes.seen === null && local !== undefined) {
            write({ changes: { ...changes, seen: local } }, "global");
        }
    }, [handle.source, changes, local, write]);

    const markSeen = useCallback(
        (head: number) => {
            write({ changes: { ...changes, seen: { seq: head, ts: new Date().toISOString() } } }, "global");
        },
        [changes, write]
    );

    return { cursor, since: cursor?.seq ?? firstLook, markSeen };
}
