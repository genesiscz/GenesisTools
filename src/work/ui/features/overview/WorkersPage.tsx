import { KeptLine } from "@app/work/ui/components/DraftLine";
import { EventTime } from "@app/work/ui/components/EventTime";
import { InlineError, ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { type FilterChip, FilterChips } from "@app/work/ui/components/FilterChips";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerFaceView, WorkerName } from "@app/work/ui/components/WorkerName";
import { type WorkerFace, workerFace } from "@app/work/ui/components/worker-face";
import { changedNothing } from "@app/work/ui/features/board/board-model";
import { useKeptField } from "@app/work/ui/lib/drafts";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import type { SessionRow } from "@genesiscz/utils/work/sessions";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Input } from "@ui/arc/input/input";
import { Select } from "@ui/arc/select/select";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Bot } from "lucide-react";
import { useMemo, useState } from "react";
import { type ClaimLine, type WorkerCard, workerCards, workerLastSeen } from "./needs-model";
import { spotterLabel, type TriageRow } from "./overview-model";
import { workerAnchor } from "./WorkerLink";
import {
    actorIs,
    actorOf,
    cardPasses,
    harnessKey,
    sessionPasses,
    WORKERS_SHOW,
    type WorkersFilter,
    type WorkersSearch,
} from "./workers-filter";

const OUTLINE_LIMIT = 20000;
const JOURNAL_LIMIT = 500;
const ANY = "any";
/** The most sessions without an active item the page lists at once; the search narrows the rest. */
const IDLE_LIMIT = 50;

/** What a release of `asked` claims did, when the store gave back `released` of them. */
function releaseNote(released: number, asked: number): string {
    if (released === 0) {
        return "The store released nothing.";
    }

    if (released < asked) {
        return `Released ${released} of ${asked} items; the store changed nothing on the others.`;
    }

    return `Released ${released} ${released === 1 ? "item" : "items"}; they are open again.`;
}

/** What a release says when it stopped at an error: the claims after it were never asked. */
function stoppedNote(released: number, asked: number): string {
    return `Released ${released} of ${asked} items, then stopped at an error; the rest were not tried.`;
}

const SHOW_LABEL: Record<(typeof WORKERS_SHOW)[number], string> = {
    all: "Every worker",
    live: "Live sessions",
    gone: "With a gone session",
};

export interface WorkersPageProps {
    search: WorkersSearch;
    onSearchChange: (patch: Partial<WorkersSearch>) => void;
}

/**
 * Who holds what, since when, and which sessions are gone (M3-11). Round 4 (point 6): each worker by name, a filter as
 * the Activity page has (name or id, harness, live or gone, project), and with a filter, the sessions that hold nothing.
 */
export function WorkersPage({ search, onSearchChange }: WorkersPageProps) {
    const projects = useQuery(workQuery("projects", {}));
    const outline = useQuery(workQuery("outline", { all: true, depth: 32, limit: OUTLINE_LIMIT }));
    const triage = useQueries({
        queries: (projects.data ?? []).map((project) => workQuery("triage", { project }, { project })),
        combine: (results) => ({
            pending: results.some((result) => result.isPending),
            rows: results.flatMap((result) => result.data ?? []),
        }),
    });
    const goneRefs = useMemo(
        () => new Set(triage.rows.filter((row) => row.group === "active-worker-gone").map((row) => row.ref)),
        [triage.rows]
    );
    const reopened = useMemo(() => triage.rows.filter((row) => row.group === "reopened-no-worker"), [triage.rows]);
    const cards = useMemo(
        () => (outline.data ? workerCards(outline.data.nodes, goneRefs) : undefined),
        [outline.data, goneRefs]
    );
    const gone = cards?.filter((card) => card.goneClaims > 0).length ?? 0;
    // The newest journal lines: a worker's own last line is when its session was last seen (M3-11).
    const journal = useQuery(workQuery("changes", { limit: JOURNAL_LIMIT }));
    const sessions = useSessions();
    const { settings } = useWorkSettings();
    const [allIdle, setAllIdle] = useState(false);
    const filter: WorkersFilter = {
        ...(search.actor !== undefined ? { actor: search.actor } : {}),
        q: search.q ?? "",
        show: search.show ?? settings.people.workersShow,
        ...(search.harness !== undefined ? { harness: search.harness } : {}),
        ...(search.project !== undefined ? { project: search.project } : {}),
    };
    const faces = useMemo(
        () => new Map((cards ?? []).map((card) => [card.worker, workerFace(card.worker, sessions.data)])),
        [cards, sessions.data]
    );
    const faceOf = (card: WorkerCard): WorkerFace => faces.get(card.worker) ?? workerFace(card.worker, null);
    const shown = (cards ?? []).filter((card) => cardPasses(card, faceOf(card), filter));
    const filtered =
        search.actor !== undefined ||
        search.q !== undefined ||
        search.harness !== undefined ||
        search.project !== undefined ||
        search.show !== undefined;
    // Sessions that hold no active item show only when the filter asks for sessions: by words, harness, project or live.
    const narrowing =
        filter.actor !== undefined ||
        filter.q.trim() !== "" ||
        filter.harness !== undefined ||
        filter.project !== undefined ||
        filter.show === "live";
    const holding = new Set([...faces.values()].map((face) => face.sessionId).filter((id) => id !== null));
    const idle = narrowing
        ? (sessions.data ?? []).filter((row) => !holding.has(row.sessionId) && sessionPasses(row, filter))
        : [];
    const harnesses = new Map<string, string>();

    for (const face of faces.values()) {
        harnesses.set(
            harnessKey(face),
            face.kind === "owner" ? "Owner" : (face.harnessLabel ?? face.harness ?? "Other")
        );
    }

    for (const row of sessions.data ?? []) {
        harnesses.set(row.harness, row.harnessLabel ?? row.harness);
    }

    if (search.harness !== undefined && !harnesses.has(search.harness)) {
        harnesses.set(search.harness, search.harness);
    }

    const clearAll = (): void =>
        onSearchChange({ actor: undefined, q: undefined, harness: undefined, show: undefined, project: undefined });
    const actorCard =
        search.actor === undefined
            ? undefined
            : (cards ?? []).find((card) => actorIs(card, faceOf(card), search.actor ?? ""));
    const chips: FilterChip[] = [
        ...(search.project !== undefined
            ? [
                  {
                      key: "project",
                      label: "Project",
                      value: <LabelChip kind="project" value={search.project} />,
                      words: search.project,
                      onClear: () => onSearchChange({ project: undefined }),
                  },
              ]
            : []),
        ...(search.actor !== undefined
            ? [
                  {
                      key: "actor",
                      label: "Who",
                      value:
                          actorCard !== undefined ? (
                              <WorkerFaceView face={faceOf(actorCard)} />
                          ) : (
                              <WorkerName who={search.actor} />
                          ),
                      words: search.actor,
                      onClear: () => onSearchChange({ actor: undefined }),
                  },
              ]
            : []),
        ...(search.harness !== undefined
            ? [
                  {
                      key: "harness",
                      label: "Harness",
                      value: harnesses.get(search.harness) ?? search.harness,
                      words: harnesses.get(search.harness) ?? search.harness,
                      onClear: () => onSearchChange({ harness: undefined }),
                  },
              ]
            : []),
        ...(search.show !== undefined
            ? [
                  {
                      key: "show",
                      label: "Show",
                      value: SHOW_LABEL[search.show],
                      words: SHOW_LABEL[search.show],
                      onClear: () => onSearchChange({ show: undefined }),
                  },
              ]
            : []),
        ...(search.q !== undefined
            ? [
                  {
                      key: "q",
                      label: "Find",
                      value: search.q,
                      words: search.q,
                      onClear: () => onSearchChange({ q: undefined }),
                  },
              ]
            : []),
    ];

    return (
        <div className="flex flex-col" data-workers>
            <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Workers</h1>
                <p className="text-[0.8125rem] text-muted-foreground">
                    {cards === undefined
                        ? "Reading the claims"
                        : `${cards.length} ${cards.length === 1 ? "worker holds" : "workers hold"} active items${triage.pending ? "" : gone > 0 ? `, ${gone} of them gone` : ", none gone"}.`}
                </p>
            </header>
            <div
                className="grid grid-cols-2 gap-3 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3 md:grid-cols-5"
                data-workers-filter
            >
                <Select
                    label="Project"
                    value={search.project ?? ANY}
                    options={[
                        { value: ANY, label: "Every project" },
                        ...(projects.data ?? []).map((project) => ({ value: project, label: project })),
                    ]}
                    onValueChange={(value) => onSearchChange({ project: value === ANY ? undefined : value })}
                />
                <Select
                    label="Who"
                    value={actorCard?.worker ?? search.actor ?? ANY}
                    options={[
                        { value: ANY, label: "Anyone" },
                        ...(cards ?? []).map((card) => ({
                            value: card.worker,
                            label: faceOf(card).title ?? faceOf(card).text,
                        })),
                        ...(search.actor !== undefined && actorCard === undefined
                            ? [{ value: search.actor, label: search.actor }]
                            : []),
                    ]}
                    onValueChange={(value) => onSearchChange({ actor: value === ANY ? undefined : value })}
                />
                <Select
                    label="Harness"
                    value={search.harness ?? ANY}
                    options={[
                        { value: ANY, label: "Any harness" },
                        ...[...harnesses.entries()]
                            .sort(([, a], [, b]) => a.localeCompare(b))
                            .map(([value, label]) => ({ value, label })),
                    ]}
                    onValueChange={(value) => onSearchChange({ harness: value === ANY ? undefined : value })}
                />
                <Select
                    label="Show"
                    value={filter.show}
                    options={WORKERS_SHOW.map((value) => ({ value, label: SHOW_LABEL[value] }))}
                    onValueChange={(value) => onSearchChange({ show: WORKERS_SHOW.find((show) => show === value) })}
                />
                <Input
                    label="Find"
                    placeholder="Name, session id or project"
                    value={search.q ?? ""}
                    onChange={(event) => {
                        const value = event.target.value;
                        onSearchChange({ q: value.trim().length > 0 ? value : undefined });
                    }}
                />
            </div>
            <FilterChips
                chips={chips}
                onClearAll={clearAll}
                count={
                    filtered && cards !== undefined
                        ? `${shown.length} of ${cards.length} ${cards.length === 1 ? "worker" : "workers"}`
                        : undefined
                }
            >
                {filter.show === "live" && sessions.data === null && (
                    <span className="work-tone-warn">
                        This store cannot tell which sessions live yet; restart the work server.
                    </span>
                )}
            </FilterChips>
            {projects.isError && (
                <ReadError
                    error={projects.error}
                    onRetry={() => void projects.refetch()}
                    kept={projects.data !== undefined}
                />
            )}
            {outline.isError && (
                <ReadError error={outline.error} onRetry={() => void outline.refetch()} kept={cards !== undefined} />
            )}
            {cards === undefined ? (
                outline.isError ? null : (
                    <LoadingRows />
                )
            ) : shown.length === 0 && idle.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<Bot />}
                    title={filtered ? "No worker matches the filters" : "Nobody holds an item"}
                    hint={
                        filtered
                            ? "Clear a filter above to see more."
                            : "An item a session or you claim shows here with its worker."
                    }
                    action={
                        filtered ? (
                            <Button variant="secondary" size="sm" onClick={clearAll}>
                                Clear the filters
                            </Button>
                        ) : (
                            <Link to="/all" search={{ ready: true }} className="work-link">
                                Pick an item that is ready to start
                            </Link>
                        )
                    }
                />
            ) : (
                shown.map((card) => (
                    <WorkerBlock
                        key={card.worker}
                        card={card}
                        face={faceOf(card)}
                        goneRefs={goneRefs}
                        lastSeen={
                            journal.data === undefined ? undefined : workerLastSeen(journal.data.changes, card.worker)
                        }
                    />
                ))
            )}
            {idle.length > 0 && (
                <section className="pt-4" aria-label="Sessions that hold no active item" data-workers-idle>
                    <h2 className="px-[var(--work-pad-x)] text-[0.8125rem] font-medium">
                        Sessions that hold no active item
                    </h2>
                    <div className="work-rows border-t border-[var(--work-hairline)]">
                        {(allIdle ? idle : idle.slice(0, IDLE_LIMIT)).map((row) => (
                            <SessionLine
                                key={row.sessionId}
                                row={row}
                                face={workerFace(row.sessionId, sessions.data)}
                            />
                        ))}
                    </div>
                    {idle.length > IDLE_LIMIT && (
                        <button
                            type="button"
                            className="work-link px-[var(--work-pad-x)] py-2 text-xs"
                            aria-expanded={allIdle}
                            onClick={() => setAllIdle((open) => !open)}
                        >
                            {allIdle ? `Show the first ${IDLE_LIMIT}` : `Show all ${idle.length} sessions`}
                        </button>
                    )}
                </section>
            )}
            {reopened.length > 0 && (
                <section className="pt-4" aria-label="Reopened, no worker">
                    <h2 className="px-[var(--work-pad-x)] text-[0.8125rem] font-medium">
                        Reopened, and the session is gone
                    </h2>
                    <div className="work-rows border-t border-[var(--work-hairline)]">
                        {reopened.map((row) => (
                            <ReopenedRow key={row.ref} row={row} />
                        ))}
                    </div>
                </section>
            )}
        </div>
    );
}

/** A session that holds no active item: its name, its project and when it was last active. */
function SessionLine({ row, face }: { row: SessionRow; face: WorkerFace }) {
    return (
        <div className="work-row" data-session={row.sessionId}>
            <WorkerFaceView face={face} copy model live className="flex-1" />
            {row.project !== null && (
                <span className="hidden w-28 min-w-0 flex-none justify-end md:flex">
                    <LabelChip kind="project" value={row.project} />
                </span>
            )}
            <EventTime
                at={row.lastAt}
                label="Last active"
                prefix="active"
                className="work-count w-28 flex-none whitespace-nowrap text-end"
            />
        </div>
    );
}

function WorkerBlock({
    card,
    face,
    goneRefs,
    lastSeen,
}: {
    card: WorkerCard;
    /** Who the worker is, by name (round 4, point 12). */
    face: WorkerFace;
    goneRefs: ReadonlySet<string>;
    /** The newest journal line the worker wrote itself; undefined when none of the newest lines is its. */
    lastSeen?: string;
}) {
    const release = useWorkWrite("release");
    const [failure, setFailure] = useState<string | null>(null);
    const [done, setDone] = useState<string | null>(null);

    const releaseAll = async (claims: ClaimLine[]): Promise<void> => {
        setFailure(null);
        setDone(null);

        let released = 0;

        try {
            for (const claim of claims) {
                const reply = await release.mutateAsync({
                    params: { ref: claim.ref },
                    call: { project: claim.project },
                });

                if (!changedNothing(reply)) {
                    released++;
                }
            }

            setDone(releaseNote(released, claims.length));
        } catch (error) {
            // The releases before the refusal are done, and the claims after it were not tried.
            if (released > 0) {
                setDone(stoppedNote(released, claims.length));
            }

            setFailure(refusalWords(error));
        }
    };

    const goneClaims = card.claims.filter((claim) => goneRefs.has(claim.ref));

    return (
        <section
            id={workerAnchor(card.worker)}
            className="scroll-mt-2 border-b border-[var(--work-hairline)] py-2"
            aria-label={face.title ?? face.text}
            data-worker={card.worker}
        >
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 px-[var(--work-pad-x)] text-[0.8125rem]">
                <h2 className="flex min-w-0 items-center text-[0.8125rem] font-medium">
                    <WorkerFaceView face={face} copy model live />
                </h2>
                {card.goneClaims > 0 && (
                    <span className="work-tone-danger" data-worker-gone>
                        {card.gone ? "Session gone" : `${card.goneClaims} of its claims belong to a gone session`}
                    </span>
                )}
                <span className="text-muted-foreground">
                    <span className="work-count text-foreground">{card.claims.length}</span>{" "}
                    {card.claims.length === 1 ? "active item" : "active items"} · oldest claim{" "}
                    <EventTime at={card.oldest} label="Its oldest claim" /> ·{" "}
                    {lastSeen !== undefined ? (
                        <span data-last-seen>
                            last seen <EventTime at={lastSeen} label="Its newest journal line" />
                        </span>
                    ) : (
                        <span>
                            last change on its items{" "}
                            <EventTime at={card.lastChange} label="The newest change on its items" />
                        </span>
                    )}
                    {" · "}
                    <Link to="/activity" search={{ actor: actorOf(card, face) }} className="work-link inline px-0 py-0">
                        Its changes
                    </Link>
                </span>
                <span className="ml-auto flex items-center gap-1">
                    {goneClaims.length > 0 && goneClaims.length < card.claims.length && (
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={release.isPending}
                            onClick={() => void releaseAll(goneClaims)}
                        >
                            Release the gone ones
                        </Button>
                    )}
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={release.isPending}
                        onClick={() => void releaseAll(card.claims)}
                        data-release-all
                    >
                        {release.isPending ? "Releasing" : "Release all"}
                    </Button>
                </span>
            </div>
            {failure !== null && <InlineError error={failure} className="m-0 px-[var(--work-pad-x)]" />}
            {done !== null && (
                <p className="px-[var(--work-pad-x)] text-[0.8125rem] text-muted-foreground" role="status">
                    {done}
                </p>
            )}
            <div className="work-rows">
                {card.claims.map((claim) => (
                    <ClaimRow key={claim.ref} claim={claim} gone={goneRefs.has(claim.ref)} />
                ))}
            </div>
        </section>
    );
}

function ClaimRow({ claim, gone }: { claim: ClaimLine; gone: boolean }) {
    return (
        <div className="flex items-center gap-1 pr-[var(--work-pad-x)]">
            {/* The row may shrink, so a long title truncates and the button stays inside the page. */}
            <div className="min-w-0 flex-1">
                <ClaimLink claim={claim} gone={gone} />
            </div>
            {gone && <ReopenWithNote claim={claim} />}
        </div>
    );
}

/**
 * A gone session's claim back to open work with a note for the next worker (M3-11): the claim is released, then the
 * note is a comment on the item.
 */
function ReopenWithNote({ claim }: { claim: ClaimLine }) {
    const release = useWorkWrite("release");
    const comment = useWorkWrite("comment");
    const [open, setOpen] = useState(false);
    // The note is the item's draft: a click outside, Escape and a reload keep it until the reopen went through.
    const kept = useKeptField(claim.ref, "reopen-note");
    const note = kept.text;
    const [failure, setFailure] = useState<string | null>(null);
    const pending = release.isPending || comment.isPending;

    const submit = async (): Promise<void> => {
        setFailure(null);

        try {
            const reply = await release.mutateAsync({ params: { ref: claim.ref }, call: { project: claim.project } });

            if (changedNothing(reply)) {
                setFailure(releaseNote(0, 1));
                return;
            }

            if (note.trim().length > 0) {
                await comment.mutateAsync({
                    params: { ref: claim.ref, text: note.trim() },
                    call: { project: claim.project },
                });
            }

            setOpen(false);
            kept.clear();
        } catch (error) {
            setFailure(refusalWords(error));
        }
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" data-reopen-note={claim.ref}>
                    Reopen with a note
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-80 flex-col gap-2 p-3" aria-label={`Reopen ${claim.ref} with a note`}>
                <p className="text-[0.8125rem] text-muted-foreground">
                    The claim is released, so the item is open work again. The note is a comment the next worker reads.
                </p>
                <textarea
                    className="min-h-20 rounded-md border border-[var(--work-hairline)] bg-transparent p-2 text-[0.8125rem]"
                    aria-label="Note for the next worker"
                    placeholder="Where it stopped, what is left"
                    value={note}
                    onChange={(event) => kept.set(event.target.value)}
                />
                <KeptLine field={kept} words="Not sent yet: your note from" e2e="work-reopen-note-draft" />
                {failure !== null && <InlineError error={failure} className="m-0" />}
                <Button size="sm" disabled={pending} onClick={() => void submit()} data-reopen-submit>
                    {pending ? "Reopening" : "Reopen"}
                </Button>
            </PopoverContent>
        </Popover>
    );
}

function ClaimLink({ claim, gone }: { claim: ClaimLine; gone: boolean }) {
    return (
        <Link
            to="/p/$project"
            params={{ project: claim.project }}
            search={{ item: claim.ref }}
            className="work-row min-w-0 flex-1"
            data-claim={claim.ref}
        >
            <span className="work-glyph" title={labelWords("type", claim.type)}>
                <LabelIcon kind="type" value={claim.type} />
            </span>
            <span className="work-ref">{claim.ref}</span>
            <span className="work-row-title" title={claim.title}>
                {claim.title}
            </span>
            {gone && <span className="flex-none text-[0.75rem] work-tone-danger">worker gone</span>}
            <span className="hidden w-28 min-w-0 flex-none justify-end md:flex">
                <LabelChip kind="project" value={claim.project} />
            </span>
            <EventTime
                at={claim.since}
                label="Active since"
                prefix="since"
                className="work-count w-24 flex-none whitespace-nowrap text-end"
            />
        </Link>
    );
}

function ReopenedRow({ row }: { row: TriageRow }) {
    const who = row.worker ?? spotterLabel(row);

    return (
        <div className="work-row" data-ref={row.ref}>
            <span className="work-glyph" title={labelWords("type", row.type)}>
                <LabelIcon kind="type" value={row.type} />
            </span>
            <span className="work-ref">{row.ref}</span>
            <span className="work-row-title" title={row.title}>
                {row.title}
            </span>
            {who !== undefined && (
                <WorkerName who={who} className="max-w-60 flex-none text-[0.75rem] text-muted-foreground" />
            )}
        </div>
    );
}
