import { BackendLink } from "@app/work/ui/components/BackendLink";
import { KeptLine } from "@app/work/ui/components/DraftLine";
import { EventTime } from "@app/work/ui/components/EventTime";
import { InlineError, ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { OriginLine } from "@app/work/ui/components/OriginLine";
import { ItemPickerPopover } from "@app/work/ui/components/pickers";
import { verbConfirm, verbEffect, verbHeading, verbKept } from "@app/work/ui/components/verb-words";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { changedNothing } from "@app/work/ui/features/board/board-model";
import { ChecksChip } from "@app/work/ui/features/comments/ChecksChip";
import { isItemType, isSeverity } from "@app/work/ui/features/create/draft";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { clearDraft, draftScope, useKeptField, verbField } from "@app/work/ui/lib/drafts";
import { Term } from "@app/work/ui/lib/glossary";
import {
    heldFields,
    restoreEdit,
    restorePlace,
    useMove,
    useStateVerb,
    useWorkWrite,
    workQuery,
    writeWorkLoose,
} from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import { selection, useIsSelected, useSelection } from "@app/work/ui/lib/selection";
import { pushUndo, type UndoEntry, workUndo } from "@app/work/ui/lib/undo";
import { severityFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { formatCount } from "@genesiscz/utils/format";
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
    type AcceptChoice,
    acceptableRefs,
    acceptRows,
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
    // The reason of a drop is a draft: the row's own when one row drops (the same as its dialog's), else the page's.
    // Escape, a click outside and a reload keep it; Cancel and a drop that went through throw it away.
    const whyKept = useKeptField(draftScope(dropRefs ?? [], `triage:${project}`), verbField("drop"));
    const why = whyKept.text;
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
            setFailure(refusalWords(error));
            return false;
        } finally {
            setWorking((was) => new Set([...was].filter((ref) => !refs.includes(ref))));
        }
    };

    const one = (refs: string[], verb: string): Receipt => {
        const first = refs.length === 1 && refs[0] !== undefined ? byRef.get(refs[0]) : undefined;
        return first !== undefined
            ? { text: `${verb}`, item: { ref: first.ref, title: first.title } }
            : { text: `${verb} ${formatCount(refs.length, "item")}.` };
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
            const single = refs.length === 1 && refs[0] !== undefined ? byRef.get(refs[0]) : undefined;
            const title = choice.title.trim() || single?.title;
            let receipt: Receipt = UNCHANGED;
            const changed = await acceptRows({
                refs,
                before,
                choice,
                writes: {
                    accept: async () => {
                        const reply = await accept.mutateAsync({
                            params: {
                                refs,
                                type: choice.type,
                                ...(choice.severity !== undefined ? { severity: choice.severity } : {}),
                            },
                            undo: false,
                        });
                        return changedNothing(reply);
                    },
                    retitle: async (ref, next) => {
                        await edit.mutateAsync({ params: { ref, title: next }, call: { project }, undo: false });
                    },
                    move: async (ref, parent) => {
                        await move.mutateAsync({ ref, parent });
                    },
                    clearSeverity: async (ref) => {
                        await edit.mutateAsync({ params: { ref, severity: null }, call: { project }, undo: false });
                    },
                    record: ({ accepted, clears, retitled, moved }) => {
                        const done = one(refs, accepted ? "Accepted" : "Cleared the severity of");
                        // One undo for the whole accept (W3-40): back to top level, the old type, severity and title,
                        // then spotted. A value or a place changed after the accept stays (`heldFields`).
                        const call = { project };
                        const changesOf = (row: TriageRow) => {
                            const retitle = retitled && row.ref === single?.ref;
                            const judged =
                                accepted && choice.severity !== undefined && choice.severity !== row.severity;
                            const newType = accepted && choice.type !== row.type;
                            const old = {
                                ...(newType ? { type: row.type } : {}),
                                ...(clears || judged ? { severity: row.severity ?? null } : {}),
                                ...(retitle ? { title: row.title } : {}),
                            };
                            const next = {
                                ...(newType ? { type: choice.type } : {}),
                                ...(clears || judged ? { severity: clears ? null : choice.severity } : {}),
                                ...(retitle ? { title } : {}),
                            };
                            return { old, next };
                        };
                        const takeBack = async () => {
                            const kept: string[] = [];

                            for (const row of before) {
                                if (moved.has(row.ref)) {
                                    const back = await restorePlace(client, {
                                        written: choice.parent ?? null,
                                        params: { ref: row.ref, parent: null },
                                        call,
                                    });
                                    kept.push(...(back?.kept ?? []));
                                }

                                const { old, next } = changesOf(row);

                                if (Object.keys(old).length > 0) {
                                    const held = { ref: row.ref, written: next, restore: old, call };
                                    kept.push(...((await restoreEdit(client, held))?.kept ?? []));
                                }
                            }

                            if (accepted) {
                                await writeWorkLoose(client, "unaccept", { refs }, call);
                            }

                            setReceipt(null);
                            return { kept };
                        };
                        const acceptedUndo: UndoEntry = {
                            label: accepted && single !== undefined ? `Accepted "${title}"` : done.text,
                            undo: takeBack,
                            redo: async () => {
                                const kept: string[] = [];

                                // One accept per item: it sets the type and the severity, so it names them only for an item
                                // that still has the values the undo put back.
                                for (const row of accepted ? before : []) {
                                    const now = unwrapWork("show", await callWork("show", { ref: row.ref }, call)).item;
                                    const held = heldFields({
                                        written: { type: row.type, severity: row.severity ?? null },
                                        current: { type: now.type, severity: now.severity ?? null },
                                        restore: {
                                            type: choice.type,
                                            ...(choice.severity !== undefined ? { severity: choice.severity } : {}),
                                        },
                                    });
                                    kept.push(...held.kept.map((field) => `the ${field} of "${now.title}"`));
                                    await writeWorkLoose(client, "accept", { refs: [row.ref], ...held.params }, call);
                                }

                                for (const row of before) {
                                    // The accept above set the type and the severity; only the rest is left.
                                    const { old, next } = changesOf(row);
                                    const rest = {
                                        ...(clears ? { severity: null } : {}),
                                        ...("title" in next ? { title: next.title } : {}),
                                    };

                                    if (Object.keys(rest).length > 0) {
                                        const held = { ref: row.ref, written: old, restore: rest, call };
                                        kept.push(...((await restoreEdit(client, held))?.kept ?? []));
                                    }

                                    if (accepted && choice.parent !== undefined) {
                                        const again = await restorePlace(client, {
                                            written: null,
                                            params: { ref: row.ref, parent: choice.parent },
                                            call,
                                        });
                                        kept.push(...(again?.kept ?? []));
                                    }
                                }

                                return { kept };
                            },
                        };
                        pushUndo(acceptedUndo);
                        receipt = {
                            ...done,
                            ...(done.item !== undefined && single !== undefined && title !== undefined
                                ? { item: { ref: single.ref, title } }
                                : {}),
                            ...(accepted ? { note: "It is open work now." } : {}),
                            undo: () => void workUndo.undo(acceptedUndo),
                        };
                    },
                },
            });
            return changed ? receipt : UNCHANGED;
        });

    const onDrop = (): void => {
        const refs = dropRefs ?? [];
        void run(refs, async () => {
            const reply = await drop.mutateAsync({ params: { refs, why: why.trim() } });
            setDropRefs(null);
            whyKept.clear();
            return changedNothing(reply) ? UNCHANGED : one(refs, "Dropped");
        });
    };

    if (triage.isPending) {
        return <LoadingRows />;
    }

    // A failed read with nothing read before replaces the list; a failed refresh keeps the rows and says so above them.
    if (triage.isError && triage.data === undefined) {
        return <ReadError error={triage.error} onRetry={() => void triage.refetch()} />;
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
                    {triage.isError && <ReadError error={triage.error} onRetry={() => void triage.refetch()} kept />}
                    {failure !== null && dropRefs === null && acceptRefs === null && (
                        <InlineError error={failure} className="m-0 px-[var(--work-pad-x)] py-2" />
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
                            hint="Items an agent spots land here, and work whose session is gone."
                            action={
                                <Link to="/p/$project" params={{ project }} className="work-link">
                                    Open the items of {project}
                                </Link>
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
                                        // The accepted title is the item's now; its kept edit goes.
                                        for (const ref of acceptRefs) {
                                            clearDraft(ref, "accept-title");
                                        }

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
                        title={verbHeading(
                            "Drop",
                            dropRefs?.length ?? 0,
                            dropRefs?.length === 1 ? byRef.get(dropRefs[0] ?? "")?.title : undefined
                        )}
                        description={verbEffect("drop", dropRefs?.length ?? 0)}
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
                                <KeptLine field={whyKept} words={verbKept("drop")} e2e="work-triage-why-draft" />
                                <Field label="Why" htmlFor={whyId}>
                                    <Input
                                        id={whyId}
                                        value={why}
                                        autoFocus
                                        onChange={(event) => whyKept.set(event.target.value)}
                                        placeholder="Not worth doing, or already fixed elsewhere"
                                    />
                                </Field>
                                {failure !== null && <InlineError error={failure} className="m-0" />}
                            </ModalBody>
                            <ModalFooter>
                                <Button
                                    variant="quiet"
                                    disabled={drop.isPending}
                                    title="Close and throw the reason away. Escape or a click outside keeps it for the next time."
                                    onClick={() => {
                                        whyKept.clear();
                                        setDropRefs(null);
                                    }}
                                >
                                    Cancel
                                </Button>
                                <Button
                                    type="submit"
                                    variant="danger"
                                    disabled={!canDrop}
                                    aria-busy={drop.isPending || undefined}
                                    data-drop-confirm
                                >
                                    {drop.isPending ? "Dropping" : verbConfirm("Drop", dropRefs?.length ?? 0)}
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
    // An edited title is the item's draft until it is accepted: Escape, a click outside and a reload keep it.
    const titleKept = useKeptField(
        rows.length === 1 && first !== undefined ? first.ref : "",
        "accept-title",
        rows.length === 1 && first !== undefined ? acceptTitle(first.title) : ""
    );
    const title = titleKept.text;
    const titleId = useId();

    return (
        <Modal
            open
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onCancel();
                }
            }}
            title={rows.length === 1 ? "Accept this item?" : `Accept ${formatCount(rows.length, "item")}?`}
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
                        <KeptLine
                            field={titleKept}
                            words="Not accepted yet: your title from"
                            discardTitle="Go back to the title the item has"
                            e2e="work-accept-title-draft"
                        />
                    )}
                    {rows.length === 1 && (
                        <Field label="Title" htmlFor={titleId}>
                            <Input
                                id={titleId}
                                value={title}
                                autoFocus
                                onChange={(event) => titleKept.set(event.target.value)}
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
                                        <span className="truncate" title={parent ?? "Top level"}>
                                            {parent ?? "Top level"}
                                        </span>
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
                    {failure !== null && <InlineError error={failure} className="m-0" />}
                </ModalBody>
                <ModalFooter>
                    <Button
                        variant="quiet"
                        disabled={busy}
                        title="Close and throw an edited title away. Escape or a click outside keeps it for the next time."
                        onClick={() => {
                            titleKept.clear();
                            onCancel();
                        }}
                    >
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
                <h2 className="flex-none text-[0.8125rem] font-medium">{face.label}</h2>
                <span className={cn("work-count", toneClass(face.tone))} data-group-count={section.group}>
                    {shown}
                </span>
                <span className="truncate text-[0.75rem] text-muted-foreground" title={face.hint}>
                    {face.hint}
                </span>
                <button
                    type="button"
                    className="work-link ml-auto flex-none py-0.5"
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
    const acceptable =
        row.group === "spotted" || row.group === "spotted-in-finished" || row.group === "found-untouched";

    return (
        <span className="flex flex-none items-center gap-0.5 max-sm:ms-auto" data-row-actions>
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
    const detail = row.userSees ?? row.why;
    const spotter = spotterLabel(row);
    // The line under the title already says which integration found it.
    const who = row.worker ?? (row.origin === undefined ? spotter : undefined);
    const person =
        row.group === "spotted-in-finished" && row.spottedIn !== undefined ? (
            <ItemLink
                itemRef={row.spottedIn.ref}
                onOpen={onOpen}
                className="min-w-0 truncate hover:underline"
                title={`Spotted in ${row.spottedIn.title} (${row.spottedIn.ref})`}
            >
                in {row.spottedIn.title}
            </ItemLink>
        ) : who !== undefined ? (
            <WorkerName who={who} />
        ) : null;
    const facts = detail !== undefined || row.where !== undefined || row.origin !== undefined;

    return (
        <div
            className={cn(
                // On a phone the title takes a line of its own, over the ref, the time and the actions.
                "work-row max-sm:h-auto max-sm:flex-wrap max-sm:py-2",
                // A row with facts grows to hold them under its title (X-14).
                facts && "h-auto min-h-[var(--work-row-h)] py-1",
                person !== null && "max-lg:h-auto max-lg:min-h-[var(--work-row-h)] max-lg:py-1",
                pending && "opacity-50",
                open && "bg-[var(--work-selected,var(--accent))]"
            )}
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
            <span className="work-glyph" title={labelWords("type", row.type)}>
                <LabelIcon kind="type" value={row.type} />
            </span>
            <span className="work-ref max-sm:hidden">{row.ref}</span>
            <span className="flex min-w-0 flex-1 flex-col max-sm:order-first max-sm:basis-full">
                <span className="flex min-w-0 items-center gap-2">
                    <ItemLink
                        itemRef={row.ref}
                        onOpen={onOpen}
                        className="min-w-0 truncate text-start hover:underline focus-visible:underline"
                        title={row.title}
                        data-peek-ref={row.ref}
                    >
                        {row.title}
                    </ItemLink>
                    <ChecksChip checks={row.checks} />
                </span>
                <OriginLine origin={row.origin} link className="text-[0.75rem]" />
                {/* A narrower window has no column for the person, and beside the title it took the title's room. */}
                {person !== null && (
                    <span className="flex min-w-0 text-[0.75rem] text-muted-foreground lg:hidden">{person}</span>
                )}
                {/* What a user sees and where, on a line of their own under the title: they take the page's width,
                    wrap to two lines at most and keep their whole text on hover (X-14). */}
                {(detail !== undefined || row.where !== undefined) && (
                    <span className="line-clamp-2 text-[0.75rem] text-muted-foreground [overflow-wrap:anywhere]">
                        {detail !== undefined && <span title={detail}>{detail}</span>}
                        {detail !== undefined && row.where !== undefined && " · "}
                        {row.where !== undefined && (
                            <BackendLink target={row.where} relative title={`Where: ${row.where}`}>
                                <code className="work-ref" data-where>
                                    {row.where}
                                </code>
                            </BackendLink>
                        )}
                    </span>
                )}
            </span>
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
            {/* The severity keeps a column of its own, and in a wide window the person too, so the eye goes straight down. */}
            <span className={cn("flex flex-none sm:w-[5.5rem]", row.severity === undefined && "max-sm:hidden")}>
                {row.severity !== undefined && <LabelChip kind="severity" value={row.severity} />}
            </span>
            <span className="flex w-40 min-w-0 shrink text-[0.75rem] text-muted-foreground max-lg:hidden">
                {person}
            </span>
            {/* One age: when it was said, for a find; its own row is younger and says nothing more. */}
            <EventTime
                at={row.origin?.at ?? row.createdTs}
                label={row.origin !== undefined ? "Said" : row.state === "spotted" ? "Spotted" : "Created"}
                className="work-count text-end sm:min-w-16"
            />
            {actions}
        </div>
    );
}
