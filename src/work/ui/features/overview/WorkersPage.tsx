import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { changedNothing } from "@app/work/ui/features/board/board-model";
import { WorkCallError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Bot } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { type ClaimLine, type WorkerCard, workerCards, workerLastSeen } from "./needs-model";
import { spotterLabel, type TriageRow } from "./overview-model";
import { workerAnchor } from "./WorkerLink";

const OUTLINE_LIMIT = 20000;
const JOURNAL_LIMIT = 500;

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

/** Who holds what, since when, and which sessions are gone (M3-11). */
export function WorkersPage() {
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
    const hash = useLocation({ select: (location) => location.hash });

    // A worker link from the grid, a card or the detail lands on its card once the cards are drawn.
    useEffect(() => {
        if (cards !== undefined && hash !== "") {
            document.getElementById(hash)?.scrollIntoView({ block: "start" });
        }
    }, [cards, hash]);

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
            {projects.isError && <ErrorNote error={projects.error} />}
            {outline.isError && <ErrorNote error={outline.error} />}
            {cards === undefined ? (
                <LoadingRows />
            ) : cards.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<Bot />}
                    title="Nobody holds an item"
                    hint="An item a session claims shows here with its worker."
                />
            ) : (
                cards.map((card) => (
                    <WorkerBlock
                        key={card.worker}
                        card={card}
                        goneRefs={goneRefs}
                        lastSeen={
                            journal.data === undefined ? undefined : workerLastSeen(journal.data.changes, card.worker)
                        }
                        current={hash === workerAnchor(card.worker)}
                    />
                ))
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

function failureText(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
    }

    return error instanceof Error ? error.message : String(error);
}

function WorkerBlock({
    card,
    goneRefs,
    lastSeen,
    current,
}: {
    card: WorkerCard;
    goneRefs: ReadonlySet<string>;
    /** The newest journal line the worker wrote itself; undefined when none of the newest lines is its. */
    lastSeen?: string;
    /** A worker link pointed here. */
    current: boolean;
}) {
    const release = useWorkWrite("release");
    const [failure, setFailure] = useState<string | null>(null);
    const [done, setDone] = useState<string | null>(null);

    const releaseAll = async (claims: ClaimLine[]): Promise<void> => {
        setFailure(null);
        setDone(null);

        try {
            let released = 0;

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
            setFailure(failureText(error));
        }
    };

    const goneClaims = card.claims.filter((claim) => goneRefs.has(claim.ref));

    return (
        <section
            id={workerAnchor(card.worker)}
            className={cn(
                "scroll-mt-2 border-b border-[var(--work-hairline)] py-2",
                current && "bg-[var(--work-wash)] shadow-[inset_2px_0_0_var(--primary)]"
            )}
            aria-label={card.worker}
            aria-current={current ? "true" : undefined}
            data-worker={card.worker}
        >
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 px-[var(--work-pad-x)] text-[0.8125rem]">
                <h2 className="text-[0.8125rem] font-medium">{card.worker}</h2>
                {card.goneClaims > 0 && (
                    <span className="work-tone-danger" data-worker-gone>
                        {card.gone ? "Session gone" : `${card.goneClaims} of its claims belong to a gone session`}
                    </span>
                )}
                <span className="text-muted-foreground">
                    <span className="work-count text-foreground">{card.claims.length}</span> active · oldest claim{" "}
                    <span title={formatDate(card.oldest, "dayTime")}>{formatDate(card.oldest, "relative")}</span> ·{" "}
                    {lastSeen !== undefined ? (
                        <span data-last-seen title={`Its newest journal line: ${formatDate(lastSeen, "dayTime")}`}>
                            last seen {formatDate(lastSeen, "relative")}
                        </span>
                    ) : (
                        <span title={`The newest change on its items: ${formatDate(card.lastChange, "dayTime")}`}>
                            last change on its items {formatDate(card.lastChange, "relative")}
                        </span>
                    )}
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
            {failure !== null && (
                <p className="px-[var(--work-pad-x)] text-[0.8125rem] work-tone-danger" role="alert">
                    {failure}
                </p>
            )}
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
    const [note, setNote] = useState("");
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
            setNote("");
        } catch (error) {
            setFailure(failureText(error));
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
                    onChange={(event) => setNote(event.target.value)}
                />
                {failure !== null && (
                    <p className="text-[0.8125rem] work-tone-danger" role="alert">
                        {failure}
                    </p>
                )}
                <Button size="sm" disabled={pending} onClick={() => void submit()} data-reopen-submit>
                    {pending ? "Reopening" : "Reopen"}
                </Button>
            </PopoverContent>
        </Popover>
    );
}

function ClaimLink({ claim, gone }: { claim: ClaimLine; gone: boolean }) {
    const face = typeFace(claim.type);
    const Icon = face.icon;

    return (
        <Link
            to="/p/$project"
            params={{ project: claim.project }}
            search={{ item: claim.ref }}
            className="work-row min-w-0 flex-1"
            data-claim={claim.ref}
        >
            <span className="work-glyph" title={face.label}>
                <Icon className={cn("size-3.5", toneClass(face.tone))} />
            </span>
            <span className="work-ref">{claim.ref}</span>
            <span className="work-row-title" title={claim.title}>
                {claim.title}
            </span>
            {gone && <span className="flex-none text-[0.75rem] work-tone-danger">worker gone</span>}
            <span className="work-count hidden w-24 truncate text-end md:inline">{claim.project}</span>
            <span
                className="work-count w-24 flex-none whitespace-nowrap text-end"
                title={`Active since ${formatDate(claim.since, "dayTime")}`}
            >
                since {formatDate(claim.since, "relative")}
            </span>
        </Link>
    );
}

function ReopenedRow({ row }: { row: TriageRow }) {
    const face = typeFace(row.type);
    const Icon = face.icon;
    const who = row.worker ?? spotterLabel(row);

    return (
        <div className="work-row" data-ref={row.ref}>
            <span className="work-glyph" title={face.label}>
                <Icon className={cn("size-3.5", toneClass(face.tone))} />
            </span>
            <span className="work-ref">{row.ref}</span>
            <span className="work-row-title" title={row.title}>
                {row.title}
            </span>
            {who !== undefined && <span className="work-count max-w-40 truncate">{who}</span>}
        </div>
    );
}
