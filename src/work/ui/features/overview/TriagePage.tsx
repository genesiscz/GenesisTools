import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { WorkCallError } from "@app/work/ui/lib/api";
import { useStateVerb, workQuery } from "@app/work/ui/lib/hooks";
import { selection, useIsSelected, useSelection } from "@app/work/ui/lib/selection";
import { severityFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Checkbox } from "@genesiscz/utils/ui/arc/checkbox/checkbox";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { Field } from "@genesiscz/utils/ui/vitrinka/atoms/field";
import { Input } from "@genesiscz/utils/ui/vitrinka/atoms/input";
import { BulkBar } from "@genesiscz/utils/ui/vitrinka/collection/bulk-bar";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { Modal, ModalBody, ModalFooter } from "@genesiscz/utils/ui/vitrinka/layout/modal";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
    acceptableRefs,
    confirmableRefs,
    TRIAGE_GROUP_FACE,
    type TriageRow,
    type TriageSection,
    triageCounts,
    triageSections,
} from "./overview-model";

export interface TriagePageProps {
    project: string;
}

const NOTHING: ReadonlySet<string> = new Set();

/** The store's own words for a refused write; a failure that is not the store's keeps its message. */
function failureText(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
    }

    return error instanceof Error ? error.message : String(error);
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A session that left no title is named by its id; its first 8 characters tell it apart, as in the CLI. */
function shortWho(who: string | undefined): string | undefined {
    return who !== undefined && SESSION_ID.test(who) ? who.slice(0, 8) : who;
}

function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

/** What nobody owns in one project and what waits for the owner, in the groups of `triage`, with bulk verbs. */
export function TriagePage({ project }: TriagePageProps) {
    const triage = useQuery(workQuery("triage", { project }, { project }));
    const accept = useStateVerb("accept", project);
    const confirm = useStateVerb("confirm", project);
    const drop = useStateVerb("drop", project);
    const selected = useSelection();
    const [dropOpen, setDropOpen] = useState(false);
    const [why, setWhy] = useState("");
    const [failure, setFailure] = useState<string | null>(null);
    const [dropFailure, setDropFailure] = useState<string | null>(null);
    const [receipt, setReceipt] = useState<string | null>(null);
    // Rows a write took: hidden until the next read of triage, which no longer lists them.
    const [gone, setGone] = useState<ReadonlySet<string>>(NOTHING);
    const whyId = useId();

    // The selection is shared by every view; the triage page starts and leaves with none.
    useEffect(() => {
        selection.clear();
        return () => selection.clear();
    }, [project]);

    useEffect(() => {
        if (triage.dataUpdatedAt > 0) {
            setGone(NOTHING);
        }
    }, [triage.dataUpdatedAt]);

    const rows = useMemo(() => (triage.data ?? []).filter((row) => !gone.has(row.ref)), [triage.data, gone]);
    const sections = useMemo(() => triageSections(rows), [rows]);
    const ordered = useMemo(() => sections.flatMap((section) => section.rows.map((row) => row.ref)), [sections]);
    const chosen = useMemo(() => {
        const present = new Set(ordered);
        return [...selected].filter((ref) => present.has(ref));
    }, [selected, ordered]);
    const toAccept = useMemo(() => acceptableRefs(rows, new Set(chosen)), [rows, chosen]);
    const toConfirm = useMemo(() => confirmableRefs(rows, new Set(chosen)), [rows, chosen]);
    const busy = accept.isPending || confirm.isPending || drop.isPending;
    const canDrop = !drop.isPending && why.trim().length > 0 && chosen.length > 0;
    const pendingRefs = new Set<string>(
        accept.isPending
            ? (accept.variables?.params.refs ?? [])
            : confirm.isPending
              ? (confirm.variables?.params.refs ?? [])
              : drop.isPending
                ? (drop.variables?.params.refs ?? [])
                : []
    );

    /** A verb that takes the refs alone: the rows leave the page, and the line under the head says what happened. */
    const settle = async (
        write: (refs: string[]) => Promise<{ receipt?: { changes: readonly number[] } }>,
        refs: string[],
        done: string
    ): Promise<void> => {
        setFailure(null);
        setReceipt(null);

        try {
            const reply = await write(refs);
            setGone((was) => new Set([...was, ...refs]));
            selection.clear();
            setReceipt(
                reply.receipt !== undefined && reply.receipt.changes.length === 0
                    ? "The store changed nothing."
                    : `${done} ${count(refs.length, "item", "items")}.`
            );
        } catch (error) {
            setFailure(failureText(error));
        }
    };

    const onAccept = (): void => void settle((refs) => accept.mutateAsync({ params: { refs } }), toAccept, "Accepted");
    const onConfirm = (): void =>
        void settle((refs) => confirm.mutateAsync({ params: { refs } }), toConfirm, "Confirmed");

    const onDrop = (): void => {
        const refs = chosen;
        setDropFailure(null);
        setReceipt(null);
        drop.mutate(
            { params: { refs, why: why.trim() } },
            {
                onSuccess: (reply) => {
                    setGone((was) => new Set([...was, ...refs]));
                    selection.clear();
                    setDropOpen(false);
                    setWhy("");
                    setReceipt(
                        reply.receipt !== undefined && reply.receipt.changes.length === 0
                            ? "The store changed nothing."
                            : `Dropped ${count(refs.length, "item", "items")}.`
                    );
                },
                onError: (error) => setDropFailure(failureText(error)),
            }
        );
    };

    if (triage.isPending) {
        return <LoadingRows />;
    }

    if (triage.isError) {
        return <ErrorNote error={triage.error} />;
    }

    const counts = triageCounts(rows);

    return (
        // The bulk bar centres on this element, not on the whole window with its sidebar.
        <div className="flex flex-col pb-16" data-triage={project} data-bulk-anchor>
            <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Triage</h1>
                <p className="text-[0.8125rem] text-muted-foreground">
                    What nobody owns in{" "}
                    <Link to="/p/$project" params={{ project }} className="text-foreground hover:underline">
                        {project}
                    </Link>
                    . Accept turns a spotted item into open work; confirm closes an item an agent fixed; drop closes it
                    with a reason.
                </p>
            </header>
            {failure !== null && (
                <p className="px-[var(--work-pad-x)] py-2 text-[0.8125rem] work-tone-danger" role="alert">
                    {failure}
                </p>
            )}
            {receipt !== null && (
                <p className="px-[var(--work-pad-x)] py-2 text-[0.8125rem] text-muted-foreground" role="status">
                    {receipt}
                </p>
            )}
            {sections.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<Inbox />}
                    title="Nothing to triage"
                    hint={
                        <>
                            Spotted items land here, and work whose session is gone. An agent spots one with{" "}
                            <code className="work-ref">{toolCommand("work spot")} "&lt;title&gt;" --type bug</code>.
                        </>
                    }
                />
            ) : (
                sections.map((section) => (
                    <TriageGroupBlock
                        key={section.group}
                        project={project}
                        section={section}
                        count={counts[section.group]}
                        ordered={ordered}
                        pendingRefs={pendingRefs}
                    />
                ))
            )}
            <BulkBar
                count={chosen.length}
                total={rows.length}
                onClear={selection.clear}
                aria-label="Triage selection"
                verbs={
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                            setDropFailure(null);
                            setDropOpen(true);
                        }}
                    >
                        Drop
                    </Button>
                }
            >
                {counts["awaits-owner"] > 0 && (
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy || toConfirm.length === 0}
                        reason={toConfirm.length === 0 ? "Only an item that waits for you can be confirmed" : undefined}
                        onClick={onConfirm}
                        data-bulk-confirm
                    >
                        {confirm.isPending
                            ? "Confirming"
                            : toConfirm.length === chosen.length
                              ? "Confirm"
                              : `Confirm ${toConfirm.length}`}
                    </Button>
                )}
                <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy || toAccept.length === 0}
                    reason={toAccept.length === 0 ? "Only a spotted item can be accepted" : undefined}
                    onClick={onAccept}
                    data-bulk-accept
                >
                    {accept.isPending
                        ? "Accepting"
                        : toAccept.length === chosen.length
                          ? "Accept"
                          : `Accept ${toAccept.length}`}
                </Button>
            </BulkBar>
            {/* The kit's Confirm puts its detail in a paragraph, so the reason field needs the plain Modal. */}
            <Modal
                open={dropOpen}
                onOpenChange={(open) => {
                    if (!drop.isPending) {
                        setDropOpen(open);
                    }
                }}
                title={`Drop ${count(chosen.length, "item", "items")}?`}
                description="Drop closes each item. The reason stays in its log."
            >
                <form
                    onSubmit={(event) => {
                        event.preventDefault();

                        if (canDrop) {
                            onDrop();
                        }
                    }}
                >
                    <ModalBody>
                        <Field label="Why" htmlFor={whyId}>
                            <Input
                                id={whyId}
                                value={why}
                                autoFocus
                                onChange={(event) => setWhy(event.target.value)}
                                placeholder="Not worth doing, or already fixed elsewhere"
                            />
                        </Field>
                        {dropFailure !== null && (
                            <p className="m-0 text-[0.8125rem] work-tone-danger" role="alert">
                                {dropFailure}
                            </p>
                        )}
                    </ModalBody>
                    <ModalFooter>
                        <Button variant="quiet" disabled={drop.isPending} onClick={() => setDropOpen(false)}>
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            variant="danger"
                            disabled={!canDrop}
                            aria-busy={drop.isPending || undefined}
                            data-drop-confirm
                        >
                            {drop.isPending ? "Dropping" : `Drop ${count(chosen.length, "item", "items")}`}
                        </Button>
                    </ModalFooter>
                </form>
            </Modal>
        </div>
    );
}

interface TriageGroupBlockProps {
    project: string;
    section: TriageSection;
    count: number;
    ordered: readonly string[];
    pendingRefs: ReadonlySet<string>;
}

function TriageGroupBlock({ project, section, count: shown, ordered, pendingRefs }: TriageGroupBlockProps) {
    const face = TRIAGE_GROUP_FACE[section.group];
    const selected = useSelection();
    const all = section.rows.every((row) => selected.has(row.ref));

    return (
        <section className="pt-3" data-group={section.group} aria-label={face.label}>
            <div className="flex h-7 items-center gap-2 px-[var(--work-pad-x)]">
                <h2 className="text-[0.8125rem] font-medium">{face.label}</h2>
                <span className={cn("work-count", toneClass(face.tone))} data-group-count={section.group}>
                    {shown}
                </span>
                <span className="truncate text-[0.75rem] text-muted-foreground">{face.hint}</span>
                <button
                    type="button"
                    className="work-link ml-auto py-0.5"
                    onClick={() => {
                        const refs = section.rows.map((row) => row.ref);
                        selection.replace(
                            all ? [...selected].filter((ref) => !refs.includes(ref)) : [...selected, ...refs]
                        );
                    }}
                >
                    {all ? "Clear group" : "Select group"}
                </button>
            </div>
            <div className="work-rows border-t border-[var(--work-hairline)]">
                {section.rows.map((row) => (
                    <TriageLine
                        key={row.ref}
                        project={project}
                        row={row}
                        ordered={ordered}
                        pending={pendingRefs.has(row.ref)}
                    />
                ))}
            </div>
        </section>
    );
}

interface TriageLineProps {
    project: string;
    row: TriageRow;
    ordered: readonly string[];
    pending: boolean;
}

function TriageLine({ project, row, ordered, pending }: TriageLineProps) {
    const checked = useIsSelected(row.ref);
    const type = typeFace(row.type);
    const TypeIcon = type.icon;
    const severity = severityFace(row.severity);
    const detail = row.userSees ?? row.why;
    const who =
        row.group === "spotted-in-finished" && row.spottedIn !== undefined
            ? `in ${row.spottedIn.ref}`
            : shortWho(row.worker ?? row.spottedBy);

    return (
        <div
            className={cn("work-row", pending && "opacity-50")}
            aria-selected={checked}
            aria-busy={pending || undefined}
            data-ref={row.ref}
        >
            <Checkbox
                checked={checked}
                aria-label={`Select ${row.title}`}
                onClick={(event) => {
                    // Shift picks every row from the last picked one, in the order the page shows.
                    if (event.shiftKey) {
                        event.preventDefault();
                        selection.range(ordered, row.ref);
                    }
                }}
                onCheckedChange={() => selection.toggle(row.ref)}
            />
            <span className="work-glyph" title={type.label}>
                <TypeIcon className={cn("size-3.5", toneClass(type.tone))} />
            </span>
            <span className="work-ref">{row.ref}</span>
            <Link
                to="/p/$project"
                params={{ project }}
                search={{ item: row.ref }}
                className={cn(
                    "min-w-0 truncate hover:underline focus-visible:underline",
                    detail !== undefined ? "max-w-[55%]" : "flex-1"
                )}
                title={row.title}
            >
                {row.title}
            </Link>
            {/* The reason sits on the title's line, so the list keeps one row per item; the title gives up room last. */}
            {detail !== undefined && (
                <span className="min-w-0 flex-1 truncate text-[0.75rem] text-muted-foreground" title={detail}>
                    {detail}
                </span>
            )}
            {severity !== undefined && (
                <span className={cn("flex-none text-[0.75rem]", toneClass(severity.tone))}>{severity.label}</span>
            )}
            {who !== undefined && (
                <span className="work-count max-w-48 truncate" title={row.spottedIn?.title ?? who}>
                    {who}
                </span>
            )}
        </div>
    );
}
