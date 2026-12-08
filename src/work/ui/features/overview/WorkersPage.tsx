import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { WorkCallError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bot } from "lucide-react";
import { useMemo, useState } from "react";
import { type ClaimLine, type WorkerCard, workerCards } from "./needs-model";
import { spotterLabel, type TriageRow } from "./overview-model";

const OUTLINE_LIMIT = 20000;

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
                cards.map((card) => <WorkerBlock key={card.worker} card={card} goneRefs={goneRefs} />)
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

function WorkerBlock({ card, goneRefs }: { card: WorkerCard; goneRefs: ReadonlySet<string> }) {
    const release = useWorkWrite("release");
    const [failure, setFailure] = useState<string | null>(null);
    const [done, setDone] = useState<string | null>(null);

    const releaseAll = async (claims: ClaimLine[]): Promise<void> => {
        setFailure(null);
        setDone(null);

        try {
            for (const claim of claims) {
                await release.mutateAsync({ params: { ref: claim.ref }, call: { project: claim.project } });
            }

            setDone(`Released ${claims.length} ${claims.length === 1 ? "item" : "items"}; they are open again.`);
        } catch (error) {
            setFailure(failureText(error));
        }
    };

    const goneClaims = card.claims.filter((claim) => goneRefs.has(claim.ref));

    return (
        <section
            className="border-b border-[var(--work-hairline)] py-2"
            aria-label={card.worker}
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
                    <span title={formatDate(card.oldest, "dayTime")}>{formatDate(card.oldest, "relative")}</span> · last
                    change{" "}
                    <span title={formatDate(card.lastChange, "dayTime")}>
                        {formatDate(card.lastChange, "relative")}
                    </span>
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
    const face = typeFace(claim.type);
    const Icon = face.icon;

    return (
        <Link
            to="/p/$project"
            params={{ project: claim.project }}
            search={{ item: claim.ref }}
            className="work-row"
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
