/**
 * One feed of the item's comments, attempts and changes, newest first, with a field to comment. A switch shows the
 * comments alone. A text change shows the lines it changed, and a change whose earlier value the log holds offers to
 * put that value back.
 */
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueries } from "@tanstack/react-query";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Timeline, type TimelineEvent } from "@ui/arc/timeline/timeline";
import { Markdown } from "@ui/components/markdown";
import { Button } from "@ui/vitrinka/atoms/button";
import { useEffect, useMemo, useState } from "react";
import { type ChangeLine, changeLine, type TextDiff, valuesBefore } from "./model";
import { Hint, InlineError, MARKDOWN_CLASS } from "./parts";

const MINUTE_MS = 60_000;
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Items the feed names that the panel does not hold already: read one by one, so only a few. */
const READ_TITLES = 12;
const DIFF_LINES = 40;

function useNow(): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
        return () => clearInterval(timer);
    }, []);

    return now;
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/** The titles of the items the feed names: the ones the item read holds, and a few read for the rest. */
function useTitles(data: ShowResult): Map<string, string> {
    const held = useMemo(() => {
        const titles = new Map<string, string>();

        for (const row of [...data.ancestors, ...data.children, ...(data.members ?? [])]) {
            titles.set(row.ref, row.title);
        }

        return titles;
    }, [data.ancestors, data.children, data.members]);
    const missing = useMemo(() => {
        const refs = new Set<string>();

        for (const change of data.log) {
            const to = record(change.payload).to;

            if ((change.kind === "linked" || change.kind === "unlinked") && typeof to === "string" && !held.has(to)) {
                refs.add(to);
            }
        }

        return [...refs].slice(0, READ_TITLES);
    }, [data.log, held]);
    const reads = useQueries({ queries: missing.map((ref) => ({ ...workQuery("show", { ref }), retry: false })) });
    const titles = new Map(held);

    reads.forEach((read, index) => {
        if (read.data !== undefined) {
            titles.set(missing[index], read.data.item.title);
        }
    });

    return titles;
}

function DiffView({ diff }: { diff: TextDiff }) {
    const lines = [
        ...diff.removed.map((line) => ({ sign: "-", line })),
        ...diff.added.map((line) => ({ sign: "+", line })),
    ];

    if (lines.length === 0) {
        return <Hint>The text is the same as before.</Hint>;
    }

    return (
        <ul
            className="m-0 flex max-h-64 list-none flex-col overflow-auto rounded border border-[var(--work-hairline)] p-1 font-mono text-[0.6875rem]"
            aria-label="Changed lines"
        >
            {lines.slice(0, DIFF_LINES).map((entry, index) => (
                <li
                    // A line can repeat, so its place is part of the key.
                    key={`${entry.sign}${index}`}
                    className={
                        entry.sign === "-"
                            ? "work-tone-danger whitespace-pre-wrap"
                            : "work-tone-success whitespace-pre-wrap"
                    }
                >
                    {entry.sign} {entry.line}
                </li>
            ))}
            {lines.length > DIFF_LINES && (
                <li className="text-muted-foreground">{lines.length - DIFF_LINES} more lines</li>
            )}
        </ul>
    );
}

function Restore({ line, itemRef, project }: { line: ChangeLine; itemRef: string; project: string }) {
    const edit = useWorkWrite("edit");

    return (
        <div className="flex flex-col gap-1">
            <div className="flex flex-wrap gap-2">
                {(line.restore ?? []).map((entry) => (
                    <Button
                        key={entry.key}
                        size="sm"
                        variant="secondary"
                        disabled={edit.isPending}
                        onClick={() =>
                            edit.mutate({
                                params: { ref: itemRef, [entry.key]: entry.value },
                                call: { project },
                                undo: entry.label,
                            })
                        }
                    >
                        {entry.label}
                    </Button>
                ))}
            </div>
            <InlineError error={edit.error} />
        </div>
    );
}

type Show = "all" | "comments";

export function Activity({ data }: { data: ShowResult }) {
    const now = useNow();
    const [show, setShow] = useState<Show>("all");
    const titles = useTitles(data);
    const before = useMemo(() => valuesBefore(data.log), [data.log]);
    const titleKey = [...titles.entries()].map(([ref, title]) => `${ref}=${title}`).join("|");
    // titleKey stands for the titles map, which is new on every render.
    const lines = useMemo(
        () => data.log.map((change) => changeLine(change, { titles, before: before.get(change.seq) })),
        [data.log, before, titleKey]
    );
    const comments = lines.filter((line) => line.text !== undefined);
    const shown = show === "comments" ? comments : lines;
    const expandedComments = comments.map((line) => line.id);
    const events = useMemo<TimelineEvent[]>(
        () =>
            shown.map((line) => {
                const detail =
                    line.text !== undefined ? (
                        <Markdown key={line.id} md={line.text} className={MARKDOWN_CLASS} />
                    ) : line.diff !== undefined || line.restore !== undefined ? (
                        <div key={line.id} className="flex flex-col gap-2">
                            {line.diff !== undefined && <DiffView diff={line.diff} />}
                            {line.restore !== undefined && (
                                <Restore line={line} itemRef={data.item.id} project={data.item.project} />
                            )}
                        </div>
                    ) : undefined;
                return {
                    id: line.id,
                    at: line.at,
                    actor: line.actor,
                    title: line.title,
                    icon: (
                        <span className="text-[0.625rem] font-medium" title={line.actorTitle ?? line.actor}>
                            {line.initials}
                        </span>
                    ),
                    ...(detail !== undefined ? { detail } : {}),
                    ...(line.meta !== undefined && line.text === undefined ? { meta: line.meta } : {}),
                    ...(line.tone !== undefined ? { tone: line.tone } : {}),
                };
            }),
        [shown, data.item.id, data.item.project]
    );

    return (
        <div className="flex flex-col gap-3" data-section="activity">
            <Composer itemRef={data.item.id} project={data.item.project} />
            <div className="flex items-center gap-1" role="group" aria-label="Show in the activity">
                {(["all", "comments"] as const).map((value) => (
                    <Button
                        key={value}
                        size="sm"
                        variant={show === value ? "secondary" : "ghost"}
                        aria-pressed={show === value}
                        onClick={() => setShow(value)}
                    >
                        {value === "all" ? `All ${lines.length}` : `Comments ${comments.length}`}
                    </Button>
                ))}
            </div>
            {events.length === 0 ? (
                <Hint>{show === "comments" ? "No comments yet." : "Nothing happened to this item yet."}</Hint>
            ) : (
                <Timeline
                    // A new comment opens expanded: the feed takes the open rows only when it mounts.
                    key={`${show}:${expandedComments.join(" ")}`}
                    events={events}
                    now={now}
                    label="Activity"
                    timeZone={TIME_ZONE}
                    locale="en-GB"
                    defaultExpanded={expandedComments}
                    headingLevel={4}
                />
            )}
        </div>
    );
}

function Composer({ itemRef, project }: { itemRef: string; project: string }) {
    const comment = useWorkWrite("comment");
    const [text, setText] = useState("");

    const send = (): void => {
        if (text.trim().length === 0) {
            return;
        }

        comment.mutate(
            { params: { ref: itemRef, text: text.trim() }, call: { project } },
            { onSuccess: () => setText("") }
        );
    };

    return (
        <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
                event.preventDefault();
                send();
            }}
        >
            <Textarea
                label="Comment"
                rows={3}
                value={text}
                placeholder="Write a comment. Markdown works."
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        send();
                    }
                }}
            />
            <div className="flex justify-end">
                <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    shortcut="⌘↵"
                    disabled={comment.isPending || text.trim().length === 0}
                >
                    Comment
                </Button>
            </div>
            <InlineError error={comment.error} />
        </form>
    );
}
