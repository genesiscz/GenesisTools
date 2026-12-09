/**
 * The dashboard's own inbox: changes of the items you watch (and of what is below a watched epic) and comments that
 * mention you, since you last looked. The owner's own changes are left out, as in the digest.
 */
import { type ChangeRow, changeActorLabel, changeText } from "@app/work/ui/features/activity/activity-model";
import { mentionsOwner } from "./mentions";

export interface NoticeRules {
    watched: boolean;
    mentions: boolean;
}

export interface Notice {
    seq: number;
    ts: string;
    item: string;
    project: string;
    reason: "watched" | "mention";
    /** Who made the change, as the activity page names them. */
    who: string;
    /** What changed, in the store's words. */
    what: string;
}

function textOf(data: unknown): string | undefined {
    if (typeof data !== "object" || data === null) {
        return undefined;
    }

    const text = Reflect.get(data, "text");
    return typeof text === "string" ? text : undefined;
}

/** The notices of a page of the changes feed, newest first; `scope` holds the watched items and what is below them. */
export function noticesOf(rows: readonly ChangeRow[], scope: ReadonlySet<string>, rules: NoticeRules): Notice[] {
    const out: Notice[] = [];

    for (const row of rows) {
        if (row.actor === "owner") {
            continue;
        }

        const text = row.kind === "commented" || row.kind === "comment-edited" ? textOf(row.data) : undefined;
        const reason =
            rules.mentions && text !== undefined && mentionsOwner(text)
                ? "mention"
                : rules.watched && scope.has(row.item)
                  ? "watched"
                  : undefined;

        if (reason === undefined) {
            continue;
        }

        out.push({
            seq: row.seq,
            ts: row.ts,
            item: row.item,
            project: row.project,
            reason,
            who: changeActorLabel(row),
            what: changeText(row) || row.kind,
        });
    }

    return out;
}

/** The items a watch covers: the watched ones, and every item below a watched one (`above` names each one's parent). */
export function watchScope(watched: readonly string[], above: ReadonlyMap<string, string | null>): Set<string> {
    const roots = new Set(watched);
    const scope = new Set(watched);

    for (const ref of above.keys()) {
        let up = above.get(ref) ?? null;
        const path = new Set<string>();

        while (up !== null && !path.has(up)) {
            if (roots.has(up)) {
                scope.add(ref);
                break;
            }

            path.add(up);
            up = above.get(up) ?? null;
        }
    }

    return scope;
}
