/**
 * A write the store refused because the item changed since the panel read it (REV_CONFLICT). The panel says who
 * changed it and when, shows the two versions, and lets the person keep theirs (the save runs again on the new
 * revision) or take the stored one (the draft is thrown away).
 */
import { WorkCallError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { Button } from "@ui/vitrinka/atoms/button";
import { previewSides, textDiff } from "./model";

export interface RevConflict {
    rev: number;
    changedBy?: string;
    changedTs?: string;
    fields: string[];
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/** The conflict a refused write carries, or null for any other failure. */
export function revConflictOf(error: unknown): RevConflict | null {
    if (!(error instanceof WorkCallError)) {
        return null;
    }

    const diagnostic = error.diagnostics.find((entry) => entry.code === "REV_CONFLICT");

    if (diagnostic === undefined) {
        return null;
    }

    const data = record(diagnostic.data);
    return {
        rev: typeof data.rev === "number" ? data.rev : -1,
        ...(typeof data.changedBy === "string" ? { changedBy: data.changedBy } : {}),
        ...(typeof data.changedTs === "string" ? { changedTs: data.changedTs } : {}),
        fields: Array.isArray(data.fields)
            ? data.fields.filter((field): field is string => typeof field === "string")
            : [],
    };
}

/** How many times one save writes before it shows the newest conflict to the person. */
const SAVE_ATTEMPTS = 5;

/**
 * Saves a text over the changes made since it was read, when they left its own fields alone: a file that was attached
 * or a new severity is no conflict with the words. Any other change still is one.
 */
export async function saveOver<T>(
    fields: readonly string[],
    ifRev: number | undefined,
    write: (ifRev: number | undefined) => Promise<T>
): Promise<T> {
    let rev = ifRev;

    for (let attempt = 1; ; attempt += 1) {
        try {
            return await write(rev);
        } catch (error) {
            const conflict = revConflictOf(error);

            if (
                attempt >= SAVE_ATTEMPTS ||
                conflict === null ||
                rev === undefined ||
                conflict.rev <= rev ||
                conflict.fields.length === 0 ||
                conflict.fields.some((field) => fields.includes(field))
            ) {
                throw error;
            }

            rev = conflict.rev;
        }
    }
}

const SHOWN_LINES = 12;

export function ConflictNote({
    conflict,
    theirs,
    mine,
    onKeepMine,
    onTakeTheirs,
    busy = false,
}: {
    conflict: RevConflict;
    /** The stored value now; undefined while the new read is on its way. */
    theirs: string | undefined;
    mine: string;
    onKeepMine: () => void;
    onTakeTheirs: () => void;
    busy?: boolean;
}) {
    const who = conflict.changedBy ?? "another session";
    const when = conflict.changedTs === undefined ? "" : ` at ${formatDate(conflict.changedTs, "dayTime")}`;
    const diff = theirs === undefined ? undefined : textDiff(theirs, mine);
    const preview = previewSides(diff?.removed ?? [], diff?.added ?? [], SHOWN_LINES);
    const lines = [
        ...preview.removed.map((line) => ({ side: "theirs" as const, line })),
        ...preview.added.map((line) => ({ side: "mine" as const, line })),
    ];

    return (
        <div
            className="mt-2 flex flex-col gap-2 rounded-md border border-[var(--work-tone-warn,var(--work-hairline))] p-2 text-[0.8125rem]"
            role="alert"
            data-e2e="work-rev-conflict"
        >
            <p className="m-0">
                {who} changed this item{when}
                {conflict.fields.length > 0 ? ` (${conflict.fields.join(", ")})` : ""} while you edited it. Your version
                is not saved yet.
            </p>
            {theirs === undefined ? (
                <p className="m-0 text-xs text-muted-foreground">Reading their version.</p>
            ) : lines.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">Their version and yours are the same.</p>
            ) : (
                <ul
                    className="m-0 flex max-h-48 list-none flex-col overflow-auto rounded border border-[var(--work-hairline)] p-1 font-mono text-[0.6875rem]"
                    aria-label="What differs"
                >
                    {lines.map((entry, index) => (
                        <li
                            // The lines repeat, so the place in the list is part of the key.
                            key={`${entry.side}:${index}`}
                            className={
                                entry.side === "theirs"
                                    ? "work-tone-danger whitespace-pre-wrap"
                                    : "work-tone-success whitespace-pre-wrap"
                            }
                        >
                            {entry.side === "theirs" ? "theirs  " : "yours   "}
                            {entry.line.length > 0 ? entry.line : " "}
                        </li>
                    ))}
                    {preview.more > 0 && <li className="text-muted-foreground">{preview.more} more lines differ</li>}
                </ul>
            )}
            <div className="flex flex-wrap gap-2">
                <Button
                    size="sm"
                    variant="primary"
                    reason={
                        busy
                            ? "Saving…"
                            : theirs === undefined
                              ? "Reading their version first; it shows above in a moment"
                              : undefined
                    }
                    onClick={onKeepMine}
                >
                    Keep mine
                </Button>
                <Button size="sm" variant="secondary" reason={busy ? "Saving…" : undefined} onClick={onTakeTheirs}>
                    Take theirs
                </Button>
            </div>
        </div>
    );
}
