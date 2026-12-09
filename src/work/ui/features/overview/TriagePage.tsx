import { ItemLink } from "@app/work/ui/components/ItemLink";
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { ItemPickerPopover } from "@app/work/ui/components/pickers";
import { changedNothing } from "@app/work/ui/features/board/board-model";
import { ChecksChip } from "@app/work/ui/features/comments/ChecksChip";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { WorkCallError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { Term } from "@app/work/ui/lib/glossary";
import { useMove, useStateVerb, useWorkWrite, workQuery, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { selection, useIsSelected, useSelection } from "@app/work/ui/lib/selection";
import { pushUndo, workUndo } from "@app/work/ui/lib/undo";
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
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Select } from "@ui/arc/select/select";
import { Inbox } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import {
    acceptableRefs,
    acceptTitle,
    confirmableRefs,
    duplicateRefs,
    spotterLabel,
    type TakenRows,
    TRIAGE_GROUP_FACE,
    type TriageRow,
    type TriageSection,
    triageCounts,
    triageSections,
    withoutTaken,
} from "./overview-model";

export interface TriagePageProps {
    project: string;
    /** The item open beside the list (the URL's ?item). */
    item?: string;
    /** Opens an item beside the list, or closes the detail with undefined; the list stays (W1-52). */
    onOpenItem: (ref: string | undefined) => void;
}

const NOTHING: ReadonlySet<string> = new Set();
const NONE_TAKEN: TakenRows = { readAt: 0, refs: NOTHING };
const UNCHANGED: Receipt = { text: "The store changed nothing.", changedNothing: true };
const NOT_JUDGED = "none";

/** The store's own words for a refused write; a failure that is not the store's keeps its message. */
function failureText(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
    }

    return error instanceof Error ? error.message : String(error);
}

function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

function isItemType(value: string): value is ItemType {
    return ITEM_TYPES.some((type) => type === value);
}

function isSeverity(value: string): value is Severity {
    return SEVERITIES.some((severity) => severity === value);
}

const TYPE_OPTIONS = ITEM_TYPES.filter((type) => type !== "handoff").map((type) => ({
    value: type,
    label: typeFace(type).label,
}));
const SEVERITY_OPTIONS = [
    { value: NOT_JUDGED, label: "Not judged" },
    ...SEVERITIES.map((severity) => ({ value: severity, label: severityFace(severity)?.label ?? severity })),
];

/** What a write did, for the line under the head: words, and the item to open when there is one. */
interface Receipt {
    text: string;
    item?: { ref: string; title: string };
    note?: string;
    /** The store took the write and changed no item, so the rows stay. */
    changedNothing?: boolean;
    /** Takes the write back; the receipt offers it as a button. */
    undo?: () => void;
}

/** The dialog's choices for an accept (W3-40): the type, the severity, a parent and, for one item, the title. */
interface AcceptChoice {
    type: ItemType;
    severity: Severity | undefined;
    parent: string | undefined;
    title: string;
}

/** What nobody owns in one project and what waits for the owner, in the groups of `triage`, with verbs per row. */
export function TriagePage({ project, item, onOpenItem }: TriagePageProps) {
    const triage = useQuery(workQuery("triage", { project }, { project }));
    const client = useQueryClient();
    const accept = useStateVerb("accept", project);
    const confirm = useStateVerb("confirm", project);
    const drop = useStateVerb("drop", project);
    const release = useStateVerb("release", project);
    const edit = useWorkWrite("edit");
    const link = useWorkWrite("link");
    const move = useMove(project);
    const selected = useSelection();
    // The refs a drop or an accept dialog acts on: a row's own verb opens it for one row, the bulk bar for the selection.
    const [dropRefs, setDropRefs] = useState<string[] | null>(null);
    const [acceptRefs, setAcceptRefs] = useState<string[] | null>(null);
    const [why, setWhy] = useState("");
    const [failure, setFailure] = useState<string | null>(null);
    const [receipt, setReceipt] = useState<Receipt | null>(null);
    // Rows a write took: hidden until the next read of triage, which no longer lists them.
    const [gone, setGone] = useState(NONE_TAKEN);
    const [working, setWorking] = useState<ReadonlySet<string>>(NOTHING);
    const whyId = useId();

    // The selection is shared by every view; the triage page starts and leaves with none.
    useEffect(() => {
        selection.clear();
        return () => selection.clear();
    }, [project]);

    const rows = useMemo(
        () => withoutTaken(triage.data ?? [], gone, triage.dataUpdatedAt),
        [triage.data, gone, triage.dataUpdatedAt]
    );
    const byRef = useMemo(() => new Map(rows.map((row) => [row.ref, row])), [rows]);
    const sections = useMemo(() => triageSections(rows), [rows]);
    const duplicates = useMemo(() => duplicateRefs(rows), [rows]);
    const ordered = useMemo(() => sections.flatMap((section) => section.rows.map((row) => row.ref)), [sections]);
    const chosen = useMemo(() => {
        const present = new Set(ordered);
        return [...selected].filter((ref) => present.has(ref));
    }, [selected, ordered]);
    const toAccept = useMemo(() => acceptableRefs(rows, new Set(chosen)), [rows, chosen]);
    const toConfirm = useMemo(() => confirmableRefs(rows, new Set(chosen)), [rows, chosen]);
    const busy = working.size > 0;
    const canDrop = !drop.isPending && why.trim().length > 0 && (dropRefs?.length ?? 0) > 0;

    /** Runs one write for some rows: they dim while it runs and leave the page when it lands. */
    const run = async (refs: string[], write: () => Promise<Receipt>): Promise<boolean> => {
        setFailure(null);
        setReceipt(null);
        setWorking((was) => new Set([...was, ...refs]));

        // The read the person acted on; a newer one is already past this write.
        const readAt = triage.dataUpdatedAt;

        try {
            const done = await write();

            if (done.changedNothing !== true) {
                setGone((was) => ({
                    readAt,
                    refs: new Set([...(was.readAt === readAt ? was.refs : []), ...refs]),
                }));
                selection.replace([...selection.get()].filter((ref) => !refs.includes(ref)));
            }

            setReceipt(done);
            return true;
        } catch (error) {
            setFailure(failureText(error));
            return false;
        } finally {
            setWorking((was) => new Set([...was].filter((ref) => !refs.includes(ref))));
        }
    };

    const one = (refs: string[], verb: string): Receipt => {
        const first = refs.length === 1 && refs[0] !== undefined ? byRef.get(refs[0]) : undefined;
        return first !== undefined
            ? { text: `${verb}`, item: { ref: first.ref, title: first.title } }
            : { text: `${verb} ${count(refs.length, "item", "items")}.` };
    };

    const onConfirm = (refs: string[]): void =>
        void run(refs, async () => {
            const reply = await confirm.mutateAsync({ params: { refs } });
            return changedNothing(reply) ? UNCHANGED : one(refs, "Confirmed");
        });

    const onRelease = (ref: string): void =>
        void run([ref], async () => {
            const reply = await release.mutateAsync({ params: { ref } });
            return changedNothing(reply) ? UNCHANGED : one([ref], "Released, open again:");
        });

    const onDuplicate = (ref: string, of: string): void =>
        void run([ref], async () => {
            const linked = await link.mutateAsync({ params: { ref, kind: "duplicate-of", to: of }, call: { project } });
            const dropped = await drop.mutateAsync({ params: { refs: [ref], why: `Duplicate of ${of}.` } });

            if (changedNothing(linked) && changedNothing(dropped)) {
                return UNCHANGED;
            }

            return { text: `Dropped ${ref} as a duplicate of`, item: { ref: of, title: byRef.get(of)?.title ?? of } };
        });

    const onAccept = async (refs: string[], choice: AcceptChoice): Promise<boolean> =>
        run(refs, async () => {
            const before = refs.flatMap((ref) => byRef.get(ref) ?? []);
            const reply = await accept.mutateAsync({
                params: {
                    refs,
                    type: choice.type,
                    ...(choice.severity !== undefined ? { severity: choice.severity } : {}),
                },
                undo: false,
            });

            if (changedNothing(reply)) {
                return UNCHANGED;
            }

            const single = refs.length === 1 && refs[0] !== undefined ? byRef.get(refs[0]) : undefined;
            const retitled =
                single !== undefined && choice.title.trim().length > 0 && choice.title.trim() !== single.title;

            if (single !== undefined && retitled) {
                await edit.mutateAsync({
                    params: { ref: single.ref, title: choice.title.trim() },
                    call: { project },
                    undo: false,
                });
            }

            if (choice.parent !== undefined) {
                for (const ref of refs) {
                    await move.mutateAsync({ ref, parent: choice.parent });
                }
            }

            // One undo for the whole accept (W3-40): back to top level, the old type, severity and title, then spotted.
            const takeBack = async (): Promise<void> => {
                for (const row of before) {
                    if (choice.parent !== undefined) {
                        await writeWorkLoose(client, "move", { ref: row.ref, parent: null }, { project });
                    }

                    const restore = {
                        ...(choice.type !== row.type ? { type: row.type } : {}),
                        ...(choice.severity !== undefined && choice.severity !== row.severity
                            ? { severity: row.severity ?? null }
                            : {}),
                        ...(retitled && row.ref === single?.ref ? { title: row.title } : {}),
                    };

                    if (Object.keys(restore).length > 0) {
                        await writeWorkLoose(client, "edit", { ref: row.ref, ...restore }, { project });
                    }
                }

                await writeWorkLoose(client, "unaccept", { refs }, { project });
                setReceipt(null);
            };
            const accepted: Receipt = one(refs, "Accepted");
            pushUndo({
                label: single !== undefined ? `Accepted "${choice.title.trim() || single.title}"` : accepted.text,
                undo: takeBack,
                redo: async () => {
                    await writeWorkLoose(
                        client,
                        "accept",
                        {
                            refs,
                            type: choice.type,
                            ...(choice.severity !== undefined ? { severity: choice.severity } : {}),
                        },
                        { project }
                    );
                },
            });
            return {
                ...accepted,
                ...(accepted.item !== undefined && single !== undefined
                    ? { item: { ref: single.ref, title: choice.title.trim() || single.title } }
                    : {}),
                note: "It is open work now.",
                undo: () => void workUndo.undo(),
            };
        });

    const onDrop = (): void => {
        const refs = dropRefs ?? [];
        void run(refs, async () => {
            const reply = await drop.mutateAsync({ params: { refs, why: why.trim() } });
            setDropRefs(null);
            setWhy("");
            return changedNothing(reply) ? UNCHANGED : one(refs, "Dropped");
        });
    };

    if (triage.isPending) {
        return <LoadingRows />;
    }

    if (triage.isError) {
        return <ErrorNote error={triage.error} />;
    }

    const counts = triageCounts(rows);

    return (
        <div className="work-body">
            {/* The bulk bar centres on this element, not on the whole window with its sidebar. */}
            <div className="work-main">
                <div className="work-scroll flex flex-col pb-16" data-triage={project} data-bulk-anchor>
                    <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                        <h1 className="text-base font-medium">
                            <Term word="triage" />
                        </h1>
                        <p className="text-[0.8125rem] text-muted-foreground">
                            What nobody owns in{" "}
                            <Link to="/p/$project" params={{ project }} className="text-foreground hover:underline">
                                {project}
                            </Link>
                            . Accept turns a spotted item into open work; confirm closes an item an agent fixed; drop
                            closes it with a reason. A click on a title opens it beside the list.
                        </p>
                    </header>
                    {failure !== null && dropRefs === null && acceptRefs === null && (
                        <p className="px-[var(--work-pad-x)] py-2 text-[0.8125rem] work-tone-danger" role="alert">
                            {failure}
                        </p>
                    )}
                    {receipt !== null && (
                        <p
                            className="px-[var(--work-pad-x)] py-2 text-[0.8125rem] text-muted-foreground"
                            role="status"
                            data-triage-receipt
                        >
                            {receipt.text}
                            {receipt.item !== undefined && (
                                <>
                                    {" "}
                                    <ItemLink
                                        itemRef={receipt.item.ref}
                                        onOpen={onOpenItem}
                                        className="text-foreground hover:underline"
                                        data-peek-ref={receipt.item.ref}
                                    >
                                        {receipt.item.title}
                                    </ItemLink>{" "}
                                    <Link
                                        to="/p/$project"
                                        params={{ project }}
                                        search={{ item: receipt.item.ref }}
                                        className="work-link inline py-0"
                                    >
                                        in the project
                                    </Link>
                                </>
                            )}
                            {receipt.note !== undefined && <> {receipt.note}</>}
                            {receipt.undo !== undefined && (
                                <>
                                    {" "}
                                    <button
                                        type="button"
                                        className="work-link inline py-0"
                                        onClick={receipt.undo}
                                        data-triage-undo
                                    >
                                        Undo
                                    </button>
                                </>
                            )}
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
                                    <code className="work-ref">
                                        {toolCommand("work", "spot")} "&lt;title&gt;" --type bug
                                    </code>
                                    .
                                </>
                            }
                        />
                    ) : (
                        sections.map((section) => (
                            <TriageGroupBlock key={section.group} section={section} count={counts[section.group]}>
                                {section.rows.map((row) => (
                                    <TriageLine
                                        key={row.ref}
                                        row={row}
                                        ordered={ordered}
                                        pending={working.has(row.ref)}
                                        open={item === row.ref}
                                        duplicates={duplicates.get(row.ref)}
                                        onOpen={onOpenItem}
                                        actions={
                                            <RowActions
                                                row={row}
                                                busy={busy}
                                                duplicateOf={duplicates.get(row.ref)?.[0]}
                                                onAccept={() => setAcceptRefs([row.ref])}
                                                onConfirm={() => onConfirm([row.ref])}
                                                onRelease={() => onRelease(row.ref)}
                                                onDuplicate={(of) => onDuplicate(row.ref, of)}
                                                onDrop={() => {
                                                    setFailure(null);
                                                    setDropRefs([row.ref]);
                                                }}
                                            />
                                        }
                                    />
                                ))}
                            </TriageGroupBlock>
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
                                    setFailure(null);
                                    setDropRefs(chosen);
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
                                reason={
                                    toConfirm.length === 0
                                        ? "Only an item that waits for you can be confirmed"
                                        : undefined
                                }
                                onClick={() => onConfirm(toConfirm)}
                                data-bulk-confirm
                            >
                                {toConfirm.length === chosen.length ? "Confirm" : `Confirm ${toConfirm.length}`}
                            </Button>
                        )}
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || toAccept.length === 0}
                            reason={toAccept.length === 0 ? "Only a spotted item can be accepted" : undefined}
                            onClick={() => setAcceptRefs(toAccept)}
                            data-bulk-accept
                        >
                            {toAccept.length === chosen.length ? "Accept…" : `Accept ${toAccept.length}…`}
                        </Button>
                    </BulkBar>
                    {acceptRefs !== null && (
                        <AcceptDialog
                            project={project}
                            rows={acceptRefs.flatMap((ref) => byRef.get(ref) ?? [])}
                            busy={busy}
                            failure={failure}
                            onCancel={() => {
                                setAcceptRefs(null);
                                setFailure(null);
                            }}
                            onAccept={(choice) =>
                                void onAccept(acceptRefs, choice).then((ok) => {
                                    if (ok) {
                                        setAcceptRefs(null);
                                    }
                                })
                            }
                        />
                    )}
                    {/* The kit's Confirm puts its detail in a paragraph, so the reason field needs the plain Modal. */}
                    <Modal
                        open={dropRefs !== null}
                        onOpenChange={(open) => {
                            if (!open && !drop.isPending) {
                                setDropRefs(null);
                            }
                        }}
                        title={`Drop ${count(dropRefs?.length ?? 0, "item", "items")}?`}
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
                                {failure !== null && (
                                    <p className="m-0 text-[0.8125rem] work-tone-danger" role="alert">
                                        {failure}
                                    </p>
                                )}
                            </ModalBody>
                            <ModalFooter>
                                <Button variant="quiet" disabled={drop.isPending} onClick={() => setDropRefs(null)}>
                                    Cancel
                                </Button>
                                <Button
                                    type="submit"
                                    variant="danger"
                                    disabled={!canDrop}
                                    aria-busy={drop.isPending || undefined}
                                    data-drop-confirm
                                >
                                    {drop.isPending
                                        ? "Dropping"
                                        : `Drop ${count(dropRefs?.length ?? 0, "item", "items")}`}
                                </Button>
                            </ModalFooter>
                        </form>
                    </Modal>
                </div>
            </div>
            {item !== undefined && (
                <aside className="work-detail" aria-label="Item detail">
                    <ItemPanel
                        itemRef={item}
                        host="drawer"
                        onClose={() => onOpenItem(undefined)}
                        onOpenItem={(ref) => onOpenItem(ref)}
                    />
                </aside>
            )}
        </div>
    );
}

interface AcceptDialogProps {
    project: string;
    rows: TriageRow[];
    busy: boolean;
    failure: string | null;
    onCancel: () => void;
    onAccept: (choice: AcceptChoice) => void;
}

/**
 * Accept asks before it acts (W3-40): the type, the severity and a parent apply to every item; the title, without its
 * "Spotted:" start, only when one item is accepted. Each field starts at what the item has.
 */
function AcceptDialog({ project, rows, busy, failure, onCancel, onAccept }: AcceptDialogProps) {
    const first = rows[0];
    const sameType = rows.every((row) => row.type === first?.type);
    const sameSeverity = rows.every((row) => row.severity === first?.severity);
    const [type, setType] = useState<ItemType>(sameType && first !== undefined ? first.type : "task");
    const [severity, setSeverity] = useState<Severity | undefined>(sameSeverity ? first?.severity : undefined);
    const [parent, setParent] = useState<string | undefined>(undefined);
    const [title, setTitle] = useState(rows.length === 1 && first !== undefined ? acceptTitle(first.title) : "");
    const titleId = useId();

    return (
        <Modal
            open
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onCancel();
                }
            }}
            title={rows.length === 1 ? "Accept this item?" : `Accept ${count(rows.length, "item", "items")}?`}
            description="Accept turns spotted items into open work. Set what the owner judged now; you can edit it later."
        >
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    onAccept({ type, severity, parent, title });
                }}
                data-accept-dialog
            >
                <ModalBody>
                    {rows.length === 1 && (
                        <Field label="Title" htmlFor={titleId}>
                            <Input
                                id={titleId}
                                value={title}
                                autoFocus
                                onChange={(event) => setTitle(event.target.value)}
                            />
                        </Field>
                    )}
                    <div className="grid grid-cols-2 gap-3">
                        <Select
                            label="Type"
                            value={type}
                            options={TYPE_OPTIONS}
                            onValueChange={(value) => {
                                if (isItemType(value)) {
                                    setType(value);
                                }
                            }}
                        />
                        <Select
                            label="Severity"
                            value={severity ?? NOT_JUDGED}
                            options={SEVERITY_OPTIONS}
                            onValueChange={(value) => setSeverity(isSeverity(value) ? value : undefined)}
                        />
                    </div>
                    <div className="flex flex-col gap-1">
                        <span className="text-[0.8125rem] font-medium">Parent</span>
                        <div className="flex items-center gap-2">
                            <ItemPickerPopover
                                label="Pick a parent"
                                project={project}
                                ready
                                onPick={async (ref) => setParent(ref)}
                                trigger={
                                    <button
                                        type="button"
                                        className="flex h-8 min-w-0 flex-1 items-center rounded-md border border-input bg-background px-2.5 text-start text-sm"
                                        data-accept-parent
                                    >
                                        <span className="truncate">{parent ?? "Top level"}</span>
                                    </button>
                                }
                            />
                            {parent !== undefined && (
                                <Button variant="quiet" size="sm" onClick={() => setParent(undefined)}>
                                    Clear
                                </Button>
                            )}
                        </div>
                    </div>
                    {failure !== null && (
                        <p className="m-0 text-[0.8125rem] work-tone-danger" role="alert">
                            {failure}
                        </p>
                    )}
                </ModalBody>
                <ModalFooter>
                    <Button variant="quiet" disabled={busy} onClick={onCancel}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={busy} aria-busy={busy || undefined} data-accept-confirm>
                        {busy ? "Accepting" : rows.length === 1 ? "Accept" : `Accept ${rows.length}`}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}

interface TriageGroupBlockProps {
    section: TriageSection;
    count: number;
    children: ReactNode;
}

function TriageGroupBlock({ section, count: shown, children }: TriageGroupBlockProps) {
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
                <span className="truncate text-[0.75rem] text-muted-foreground" title={face.hint}>
                    {face.hint}
                </span>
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
            <div className="work-rows border-t border-[var(--work-hairline)]">{children}</div>
        </section>
    );
}

interface RowActionsProps {
    row: TriageRow;
    busy: boolean;
    duplicateOf?: string;
    onAccept: () => void;
    onConfirm: () => void;
    onRelease: () => void;
    onDuplicate: (of: string) => void;
    onDrop: () => void;
}

/** The verbs of one row, by its group: each acts on that row alone (W1-52). */
function RowActions({ row, busy, duplicateOf, onAccept, onConfirm, onRelease, onDuplicate, onDrop }: RowActionsProps) {
    const acceptable = row.group === "spotted" || row.group === "spotted-in-finished";

    return (
        <span className="flex flex-none items-center gap-0.5" data-row-actions>
            {row.group === "awaits-owner" && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={onConfirm} data-row-confirm>
                    Confirm
                </Button>
            )}
            {acceptable && row.state === "spotted" && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={onAccept} data-row-accept>
                    Accept…
                </Button>
            )}
            {row.group === "active-worker-gone" && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={onRelease} data-row-release>
                    Release
                </Button>
            )}
            {duplicateOf !== undefined && (
                <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => onDuplicate(duplicateOf)}
                    title={`Links it as a duplicate of ${duplicateOf} and drops it`}
                    data-row-duplicate
                >
                    Duplicate
                </Button>
            )}
            <Button variant="ghost" size="sm" disabled={busy} onClick={onDrop} data-row-drop>
                Drop…
            </Button>
        </span>
    );
}

interface TriageLineProps {
    row: TriageRow;
    ordered: readonly string[];
    pending: boolean;
    open: boolean;
    duplicates?: string[];
    onOpen: (ref: string) => void;
    actions: ReactNode;
}

function TriageLine({ row, ordered, pending, open, duplicates, onOpen, actions }: TriageLineProps) {
    const checked = useIsSelected(row.ref);
    const type = typeFace(row.type);
    const TypeIcon = type.icon;
    const severity = severityFace(row.severity);
    const detail = row.userSees ?? row.why;
    const spotter = spotterLabel(row);
    const who =
        row.group === "spotted-in-finished" && row.spottedIn !== undefined
            ? `in ${row.spottedIn.ref}`
            : (row.worker ?? spotter);

    return (
        <div
            className={cn("work-row", pending && "opacity-50", open && "bg-[var(--work-selected,var(--accent))]")}
            aria-selected={checked}
            aria-current={open || undefined}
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
            <ItemLink
                itemRef={row.ref}
                onOpen={onOpen}
                className={cn(
                    "min-w-0 truncate text-start hover:underline focus-visible:underline",
                    detail !== undefined || row.where !== undefined ? "min-w-32 max-w-[45%] shrink" : "flex-1"
                )}
                title={row.title}
                data-peek-ref={row.ref}
            >
                {row.title}
            </ItemLink>
            <ChecksChip checks={row.checks} />
            {/* The reason and the place sit on the title's line, so the list keeps one row per item; they give up room
                before the title. */}
            {(detail !== undefined || row.where !== undefined) && (
                <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden text-[0.75rem] text-muted-foreground">
                    {detail !== undefined && (
                        <span className="min-w-0 truncate" title={detail}>
                            {detail}
                        </span>
                    )}
                    {row.where !== undefined && (
                        <code className="work-ref min-w-0 shrink truncate" title={`Where: ${row.where}`} data-where>
                            {row.where}
                        </code>
                    )}
                </span>
            )}
            {duplicates !== undefined && duplicates.length > 0 && (
                <ItemLink
                    itemRef={duplicates[0] ?? row.ref}
                    onOpen={onOpen}
                    className="flex-none text-[0.75rem] work-tone-warn hover:underline"
                    title={`Same title as ${duplicates.join(", ")}`}
                    data-duplicate-of={duplicates.join(" ")}
                >
                    Same title as {duplicates[0]}
                    {duplicates.length > 1 ? ` +${duplicates.length - 1}` : ""}
                </ItemLink>
            )}
            {severity !== undefined && (
                <span className={cn("flex-none text-[0.75rem]", toneClass(severity.tone))}>{severity.label}</span>
            )}
            {who !== undefined && (
                <span
                    className="work-count min-w-0 max-w-40 shrink truncate"
                    title={
                        row.spottedIn?.title ??
                        (row.worker !== undefined ? `Worker ${row.worker}` : `Spotted by ${who}`)
                    }
                >
                    {who}
                </span>
            )}
            <span
                className="work-count w-16 flex-none whitespace-nowrap text-end"
                title={formatDate(row.createdTs, "dayTime")}
                data-age
            >
                {formatDate(row.createdTs, "relative")}
            </span>
            {actions}
        </div>
    );
}
