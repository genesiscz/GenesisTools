/**
 * One feed of the item's comments, attempts and changes, newest first, with a field to comment. A switch shows the
 * comments alone. A text change shows the lines it changed, and a change whose earlier value the log holds offers to
 * put that value back. A comment shows its mentions as links, and your own ones take Edit and Delete.
 */
import { usePeople } from "@app/work/ui/components/pickers/data";
import { CommentBody, type ShownCommentLine } from "@app/work/ui/features/comments/CommentBody";
import { CommentComposer, type CommentComposerHandle } from "@app/work/ui/features/comments/CommentComposer";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueries } from "@tanstack/react-query";
import { Timeline, type TimelineEvent } from "@ui/arc/timeline/timeline";
import { Button } from "@ui/vitrinka/atoms/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { CopyLineLink, lineLink, logAnchor, useLineAnchor } from "./LineLink";
import { actorLabel, type ChangeLine, changeLine, type TextDiff, valuesBefore } from "./model";
import { Hint, InlineError } from "./parts";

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

/** The comments of the log by line id: their id, newest text, edit and delete marks, and who wrote them. */
function commentsOf(data: ShowResult): Map<string, ShownCommentLine> {
    const comments = new Map<string, ShownCommentLine>();

    for (const change of data.log) {
        if (change.kind !== "commented") {
            continue;
        }

        const payload = record(change.payload);
        const text = payload.text;
        comments.set(String(change.seq), {
            id: typeof payload.id === "string" ? payload.id : String(change.seq),
            text: typeof text === "string" ? text : "",
            ...(typeof payload.edited === "string" ? { edited: payload.edited } : {}),
            ...(payload.deleted === true ? { deleted: true } : {}),
            own: change.actor.kind === "owner",
            // The owner is named the way a mention names them, so a reply to the owner reads "@owner".
            writer: change.actor.kind === "owner" ? "owner" : actorLabel(change.actor),
        });
    }

    return comments;
}

/** The people "@" offers for this item: who it is for, who wrote on it, and the project's workers. */
function usePeopleOf(data: ShowResult): string[] {
    const workers = usePeople(data.item.project);
    return useMemo(() => {
        const names = new Set<string>();

        if (data.item.for !== undefined) {
            names.add(data.item.for);
        }

        for (const change of data.log) {
            if (change.actor.kind !== "owner") {
                names.add(actorLabel(change.actor));
            }
        }

        for (const worker of workers.data ?? []) {
            names.add(worker);
        }

        return [...names];
    }, [data.item.for, data.log, workers.data]);
}

export function Activity({ data, onOpenItem }: { data: ShowResult; onOpenItem?: (ref: string) => void }) {
    const now = useNow();
    const [show, setShow] = useState<Show>("all");
    const [editing, setEditing] = useState<string | null>(null);
    const composer = useRef<CommentComposerHandle>(null);
    const comment = useWorkWrite("comment");
    const titles = useTitles(data);
    const people = usePeopleOf(data);
    const before = useMemo(() => valuesBefore(data.log), [data.log]);
    const commentById = useMemo(() => commentsOf(data), [data]);
    const titleKey = [...titles.entries()].map(([ref, title]) => `${ref}=${title}`).join("|");
    // titleKey stands for the titles map, which is new on every render.
    const lines = useMemo(
        () => data.log.map((change) => changeLine(change, { titles, before: before.get(change.seq) })),
        [data.log, before, titleKey]
    );
    const comments = lines.filter((line) => line.text !== undefined);
    const shown = show === "comments" ? comments : lines;
    const expandedComments = comments.map((line) => line.id);
    const lastOwn = [...commentById.values()].filter((entry) => entry.own && entry.deleted !== true).at(-1);
    const itemRef = data.item.id;
    const project = data.item.project;
    const events = useMemo<TimelineEvent[]>(
        () =>
            shown.map((line) => {
                const said = commentById.get(line.id);
                const detail =
                    said !== undefined ? (
                        <CommentBody
                            key={line.id}
                            comment={said}
                            itemRef={itemRef}
                            project={project}
                            people={people}
                            editing={editing === said.id}
                            onEdit={() => setEditing(said.id)}
                            onDoneEditing={() => setEditing(null)}
                            onReply={() => composer.current?.reply(said.text, said.writer)}
                            onOpenItem={onOpenItem}
                            link={lineLink(itemRef, line.id)}
                        />
                    ) : line.diff !== undefined || line.restore !== undefined ? (
                        <div key={line.id} className="flex flex-col gap-2">
                            <span className="flex justify-end">
                                <CopyLineLink link={lineLink(itemRef, line.id)} />
                            </span>
                            {line.diff !== undefined && <DiffView diff={line.diff} />}
                            {line.restore !== undefined && <Restore line={line} itemRef={itemRef} project={project} />}
                        </div>
                    ) : undefined;
                return {
                    id: line.id,
                    at: line.at,
                    actor: line.actor,
                    title: said?.deleted === true ? "deleted a comment" : line.title,
                    // The marker carries the line's anchor: the feed has no slot for an id on the row (M2-24).
                    icon: (
                        <span
                            id={logAnchor(line.id)}
                            className="scroll-mt-16 text-[0.625rem] font-medium"
                            title={line.actorTitle ?? line.actor}
                        >
                            {line.initials}
                        </span>
                    ),
                    ...(detail !== undefined ? { detail } : {}),
                    ...(line.meta !== undefined && line.text === undefined ? { meta: line.meta } : {}),
                    ...(line.tone !== undefined ? { tone: line.tone } : {}),
                    // Your own change is not read out as news (W3-23); a change by an agent or a connector is.
                    quiet: line.own,
                };
            }),
        [shown, itemRef, project, commentById, people, editing, onOpenItem]
    );

    useLineAnchor(events.length);

    // The feed takes its open rows only when it mounts, and a remount would fold the rows, drop the focus and lose
    // an open editor. So it stays mounted, and a comment that arrives is opened by its own control.
    const feedKey = `${itemRef}:${show}`;
    const commentKey = expandedComments.join(" ");
    const seen = useRef({ feed: feedKey, ids: new Set(expandedComments) });
    useEffect(() => {
        if (seen.current.feed !== feedKey) {
            seen.current = { feed: feedKey, ids: new Set(expandedComments) };
            return;
        }

        for (const id of expandedComments) {
            if (!seen.current.ids.has(id)) {
                seen.current.ids.add(id);
                const row = document.getElementById(logAnchor(id))?.closest("li");
                row?.querySelector<HTMLElement>('[data-timeline-trigger][aria-expanded="false"]')?.click();
            }
        }
    }, [feedKey, commentKey]);

    return (
        <div className="flex flex-col gap-3" data-section="activity">
            <CommentComposer
                ref={composer}
                project={project}
                people={people}
                onSubmit={(text) => comment.mutateAsync({ params: { ref: itemRef, text }, call: { project } })}
                onEditLast={
                    lastOwn !== undefined
                        ? () => {
                              setShow("all");
                              setEditing(lastOwn.id);
                          }
                        : undefined
                }
            />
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
                    key={feedKey}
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
