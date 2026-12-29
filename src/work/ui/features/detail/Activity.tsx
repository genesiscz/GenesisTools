/**
 * One feed of the item's comments, attempts and changes, newest first, with a field to comment. A switch shows the
 * comments alone, with the note of each close (a proof, the reason of a drop or a reopen) by a setting. A text change shows the lines it changed, and a change whose earlier value the log holds offers to
 * put that value back. A comment shows its mentions as links, and your own ones take Edit and Delete.
 */
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { PairedWords } from "@app/work/ui/components/PairingLink";
import { usePeople, useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerFaceView } from "@app/work/ui/components/WorkerName";
import { faceTooltip, faceWords, type WorkerFace, workerFace } from "@app/work/ui/components/worker-face";
import { workerWords } from "@app/work/ui/components/worker-words";
import { CloseNoteBody } from "@app/work/ui/features/comments/CloseNote";
import { CommentBody, type ShownCommentLine } from "@app/work/ui/features/comments/CommentBody";
import { CommentComposer, type CommentComposerHandle } from "@app/work/ui/features/comments/CommentComposer";
import { closeNotesOf, metaWithoutNote } from "@app/work/ui/features/comments/close-notes";
import { activityDay, activityMoment } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { knownPairing } from "@app/work/ui/lib/pairing";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueries } from "@tanstack/react-query";
import { Timeline, type TimelineEvent } from "@ui/arc/timeline/timeline";
import { Button } from "@ui/vitrinka/atoms/button";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { revealText, useEditAnswer, withEditor } from "./edit-place";
import { CopyLineLink, lineLink, logAnchor, useLineAnchor } from "./LineLink";
import {
    actorLabel,
    type ChangeLine,
    changeLine,
    oneRowPerAction,
    proofOf,
    type TextDiff,
    valuesBefore,
} from "./model";
import { Hint } from "./parts";

const MINUTE_MS = 60_000;
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Items the feed names that the panel does not hold already: read one by one, so only a few. */
const READ_TITLES = 12;
const DIFF_LINES = 40;

function useNow(): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        // A hidden tab draws no clock nobody sees; it reads the time again when it shows (findings 2026-12-15).
        const tick = (): void => {
            if (document.visibilityState !== "hidden") {
                setNow(Date.now());
            }
        };
        const timer = setInterval(tick, MINUTE_MS);
        document.addEventListener("visibilitychange", tick);
        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", tick);
        };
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
    // A long change shows its first lines; the rest is one press away, never a count with no way to it.
    const [all, setAll] = useState(false);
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
            {(all ? lines : lines.slice(0, DIFF_LINES)).map((entry, index) => (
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
            {!all && lines.length > DIFF_LINES && (
                <li>
                    <button type="button" className="work-link text-muted-foreground" onClick={() => setAll(true)}>
                        Show {lines.length - DIFF_LINES} more lines
                    </button>
                </li>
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
                        reason={edit.isPending ? "Putting it back…" : undefined}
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
            <InlineError error={edit.error} onRetry={retryOf(edit)} />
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

/** The people "@" offers for this item: who it is for, given to and waits for, who wrote on it or was named, and the workers. */
function usePeopleOf(data: ShowResult): string[] {
    const workers = usePeople(data.item.project);
    return useMemo(() => {
        const names = new Set<string>();

        if (data.item.for !== undefined) {
            names.add(data.item.for);
        }

        for (const assignee of [data.item.fields.assignee, data.item.fields.waitingFor?.who]) {
            if (typeof assignee === "string" && assignee.length > 0) {
                names.add(assignee);
            }
        }

        for (const change of data.log) {
            if (change.actor.kind !== "owner") {
                names.add(actorLabel(change.actor));
            }

            // The people an earlier comment named: the store keeps them on the comment (W-10).
            const named = change.kind === "commented" ? Reflect.get(Object(change.payload), "mentions") : undefined;

            for (const name of Array.isArray(named) ? named : []) {
                if (typeof name === "string") {
                    names.add(name);
                }
            }
        }

        for (const worker of workers.data ?? []) {
            names.add(worker);
        }

        return [...names];
    }, [data.item.for, data.item.fields.assignee, data.item.fields.waitingFor?.who, data.log, workers.data]);
}

/** The line of the log that carries the proof the item shows: its newest move to fixed or done with a proof. */
function proofLineId(log: readonly Change[]): string | undefined {
    const line = [...log].sort((a, b) => b.seq - a.seq).find((change) => proofOf([change]) !== null);
    return line === undefined ? undefined : String(line.seq);
}

export function Activity({
    data,
    onOpenItem,
    proof,
}: {
    data: ShowResult;
    onOpenItem?: (ref: string) => void;
    /** The page draws the proof here, at its line of the stream, instead of under the title. */
    proof?: ReactNode;
}) {
    const now = useNow();
    const [settings] = useWorkSettings(data.item.project);
    const timeStyle = settings.activityTime;
    // A day's heading carries its short day ("9. 12."), and a row's time its day too unless the setting asks for the time
    // alone. The rule is the Activity page's too (activityMoment), so one setting reads the same on both (w_nig6fpfp).
    const formatTime = useCallback(
        (time: number) => activityMoment(time, timeStyle, new Date(now), true),
        [timeStyle, now]
    );
    const formatDay = useCallback((label: string, time: number) => activityDay(label, time, new Date(now)), [now]);
    const [show, setShow] = useState<Show>("all");
    const [editing, setEditing] = useState<string | null>(null);
    const composer = useRef<CommentComposerHandle>(null);
    const comment = useWorkWrite("comment");
    const titles = useTitles(data);
    const people = usePeopleOf(data);
    const sessions = useSessions();
    const links = settings.texts.linkRefs ? data.links : undefined;
    const before = useMemo(() => valuesBefore(data.log), [data.log]);
    // Who made each line, by its stamp: an agent's stamp carries the whole session id and its title.
    const stamps = useMemo(() => new Map(data.log.map((change) => [String(change.seq), change.actor])), [data.log]);
    const commentById = useMemo(() => commentsOf(data), [data]);
    const titleKey = [...titles.entries()].map(([ref, title]) => `${ref}=${title}`).join("|");
    // titleKey stands for the titles map, which is new on every render.
    // A person or a session in a line reads by its name, never by its whole id (V-05).
    const names = useCallback((who: string) => workerWords(who, sessions.data), [sessions.data]);
    // One row for one action: the move a claim or a give-back wrote beside it joins its row, as on the native History.
    const log = useMemo(() => oneRowPerAction(data.log), [data.log]);
    const lines = useMemo(
        () => log.map((change) => changeLine(change, { titles, names, before: before.get(change.seq) })),
        [log, before, titleKey, names]
    );
    // The note of a close (a proof, the reason of a drop or a reopen) reads as a comment: under Comments too, by a setting.
    const notes = useMemo(() => closeNotesOf(data.log), [data.log]);
    const notesInComments = settings.texts.closeNotesInComments;
    const comments = lines.filter((line) => line.text !== undefined || (notesInComments && notes.has(line.id)));
    const shown = show === "comments" ? comments : lines;
    const expandedComments = [...new Set([...comments.map((line) => line.id), ...notes.keys()])];
    const proofLine = proof === undefined ? undefined : proofLineId(data.log);
    const proofShown = proofLine !== undefined && shown.some((line) => line.id === proofLine);
    // Accent, so the proof reads as the one block of the stream that says the item is finished.
    const proofBlock =
        proof === undefined ? null : (
            <div className="[&>section]:border-primary/40 [&>section]:bg-primary/5" data-proof-accent="">
                {proof}
            </div>
        );
    const lastOwn = [...commentById.values()].filter((entry) => entry.own && entry.deleted !== true).at(-1);
    const itemRef = data.item.id;
    const project = data.item.project;
    const pairings = data.pairings;
    const events = useMemo<TimelineEvent[]>(
        () =>
            shown.map((line) => {
                const said = commentById.get(line.id);
                const note = notes.get(line.id);
                const meta = note === undefined ? line.meta : metaWithoutNote(line.meta, note);
                const detail =
                    proofShown && line.id === proofLine ? (
                        <div key={line.id}>{proofBlock}</div>
                    ) : note !== undefined ? (
                        <CloseNoteBody
                            key={line.id}
                            note={note}
                            onOpenItem={onOpenItem}
                            links={links}
                            link={lineLink(itemRef, line.id)}
                        />
                    ) : said !== undefined ? (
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
                            links={links}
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
                const stamp = stamps.get(line.id);
                const face: WorkerFace =
                    stamp !== undefined &&
                    stamp.kind === "agent" &&
                    stamp.sessionId !== null &&
                    stamp.sessionId.length > 0
                        ? workerFace(stamp, sessions.data)
                        : workerFace(line.actor, sessions.data);
                // A session reads by its title first and its short id after it, as everywhere else (w_uj1byvlr).
                return {
                    id: line.id,
                    at: line.at,
                    actor: faceWords(face),
                    // The worker face of every other place: the name, a link to its card on the Workers page (a
                    // session or the owner), and a copy control for the whole session id (w_rzfsqo8k).
                    actorView: <WorkerFaceView face={face} link={face.kind !== "name"} copy />,
                    title: said?.deleted === true ? "deleted a comment" : line.title,
                    // A pairing line links its outside item, by the name and the address the item's read gives it.
                    ...(line.pairing !== undefined
                        ? { titleView: <PairedWords pairing={knownPairing(line.pairing, pairings)} /> }
                        : {}),
                    // The marker carries the line's anchor: the feed has no slot for an id on the row (M2-24).
                    icon: (
                        <span
                            id={logAnchor(line.id)}
                            className="scroll-mt-16 text-[0.625rem] font-medium"
                            title={faceTooltip(face)}
                        >
                            {line.initials}
                        </span>
                    ),
                    ...(detail !== undefined ? { detail } : {}),
                    ...(meta !== undefined && line.text === undefined ? { meta } : {}),
                    ...(line.tone !== undefined ? { tone: line.tone } : {}),
                    // Your own change is not read out as news (W3-23); a change by an agent or a connector is.
                    quiet: line.own,
                };
            }),
        [
            shown,
            itemRef,
            project,
            commentById,
            notes,
            people,
            editing,
            onOpenItem,
            links,
            sessions.data,
            stamps,
            pairings,
            proof,
            proofLine,
            proofShown,
        ]
    );

    useLineAnchor(events.length);

    // An attachment's pen: your own comment opens its editor with the link in view; another's comment is shown.
    useEditAnswer((ask) => {
        if (ask.place.kind !== "comment") {
            return false;
        }

        const said = commentById.get(ask.place.line);

        if (said === undefined) {
            return false;
        }

        const own = said.own && said.deleted !== true;

        if (own) {
            setEditing(said.id);
        }

        const line = ask.place.line;
        revealText(() => {
            const row = document.getElementById(logAnchor(line))?.closest("li") ?? null;
            // A folded comment opens first, so its text or its editor is there to select.
            row?.querySelector<HTMLElement>('[data-timeline-trigger][aria-expanded="false"]')?.click();
            // Your own comment: the link is selected in its editor, once the editor is drawn; another's is shown.
            return own ? withEditor(row) : row;
        }, ask.target);
        return true;
    });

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
                // Each item has its own box and its own unsent draft.
                key={itemRef}
                ref={composer}
                project={project}
                people={people}
                keep={{ itemRef, field: "comment" }}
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
            {/* A proof whose line is not in this view still stands in the stream. */}
            {!proofShown && proofLineId(data.log) !== undefined && proofBlock}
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
                    formatTime={formatTime}
                    formatDay={formatDay}
                    relativeToday={false}
                />
            )}
        </div>
    );
}
