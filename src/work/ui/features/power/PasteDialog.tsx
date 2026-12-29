/**
 * "Add many items" (M1-14) and "Import" (M3-29): a textarea for a pasted list, markdown checklist or CSV, a preview
 * tree of what will be made with its count, then one batch that makes the whole tree under the chosen parent.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LabelSelect, TYPES_TO_MAKE } from "@app/work/ui/components/LabelSelect";
import { ItemPickerPopover } from "@app/work/ui/components/pickers";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { isItemType } from "@app/work/ui/features/create/draft";
import { WorkCallError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import type { ItemType } from "@genesiscz/utils/work/model/vocab";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { type KeyboardEvent, useMemo, useState } from "react";
import { type PastedRow, parsePaste, pasteCalls, rowsToMake } from "./paste";
import { failedCall, madeNote, reasonsOf, runBatch, useOpenItem } from "./run";

const EXAMPLE = [
    "Checkout with a coupon #billing",
    "  Read the coupon from the link",
    "    Keep it after a reload ~2h",
    "  - [ ] Show the saving in the total ^fri",
    "Refund to the card !high",
].join("\n");

function levels(rows: readonly PastedRow[]): number {
    return rows.reduce((deepest, row) => Math.max(deepest, row.depth + 1), 0);
}

export function PasteDialog({
    project: startProject,
    parent: startParent,
    text: startText,
    onClose,
}: {
    project?: string;
    parent?: string;
    text?: string;
    onClose: () => void;
}) {
    const client = useQueryClient();
    const openItem = useOpenItem();
    // The typed list survives Escape, a click outside, Cancel and a reload; a paste that opens the dialog starts anew.
    const kept = useKeptFields(
        `paste:${startProject ?? ""}:${startParent ?? ""}`,
        { text: startText ?? "" },
        startText !== undefined
    );
    const text = kept.values.text;
    const [project, setProject] = useState(startProject ?? "");
    const [parent, setParent] = useState(startParent);
    const [type, setType] = useState<ItemType>("task");
    const [withChecked, setWithChecked] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const projects = useQuery(workQuery("projects", {}));
    const parentItem = useItem(parent);

    const parsed = useMemo(() => parsePaste(text), [text]);
    const made = rowsToMake(parsed.rows, withChecked);
    const checked = parsed.rows.filter((row) => row.checked).length;
    const blocked = busy || made.length === 0 || project === "";

    const create = async (): Promise<void> => {
        if (blocked) {
            return;
        }

        setBusy(true);
        setFailure(undefined);
        const calls = pasteCalls(parsed.rows, { parent, type, withChecked });

        try {
            const { ids: created, undo } = await runBatch(client, {
                project,
                calls,
                label: (refs) => `Created ${refs.length} items`,
            });
            const first = created[0];
            madeNote(
                `Created ${created.length} items${parentItem.data !== undefined ? ` under "${parentItem.data.item.title}"` : ""}`,
                first === undefined ? undefined : () => openItem(parent ?? first, project),
                undo
            );
            kept.clear();
            onClose();
        } catch (error) {
            const call = error instanceof WorkCallError ? failedCall(error.diagnostics) : undefined;
            const row = call === undefined ? undefined : made[call - 1];
            setFailure(
                row === undefined
                    ? reasonsOf(error)
                    : `Line ${row.line} ("${row.title}") was refused, so it and the lines after it were not made${call !== undefined && call > 1 ? `; the ${call - 1} lines before it were` : ""}. ${reasonsOf(error)}`
            );
        } finally {
            setBusy(false);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void create();
        }
    };

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title="Add many items"
            description="One item per line. Two spaces or a tab under a line make a child; a CSV with a title column works too."
            onKeyDown={onKeyDown}
            data-e2e="work-power-paste"
        >
            <ModalBody>
                <KeptLine field={kept} words="Not added yet: your list of items from" />
                <Textarea
                    label="Items"
                    rows={8}
                    value={text}
                    placeholder={EXAMPLE}
                    autoFocus
                    disabled={busy}
                    description="Bullets and check boxes are stripped. #tag !high ^fri @person ~3h /bug and due:2026-12-20 work on every line."
                    className="font-mono text-[0.8125rem]"
                    onChange={(event) => kept.set({ text: event.target.value })}
                />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <LabelSelect
                        kind="project"
                        label="Project"
                        value={project}
                        values={projects.data ?? []}
                        placeholder="Pick a project"
                        allowNew
                        disabled={busy}
                        onChange={(next) => {
                            setProject(next.trim());
                            setParent(undefined);
                        }}
                    />
                    <LabelSelect
                        kind="type"
                        label="Type of a line that names none"
                        value={type}
                        values={TYPES_TO_MAKE}
                        onChange={(value) => {
                            if (isItemType(value)) {
                                setType(value);
                            }
                        }}
                    />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">Under</span>
                    <ItemPickerPopover
                        label="Parent of the top lines"
                        project={project === "" ? undefined : project}
                        onPick={async (ref) => setParent(ref)}
                        trigger={
                            <button type="button" className="work-link h-7 px-1" disabled={project === ""}>
                                {parent === undefined ? "the top level" : (parentItem.data?.item.title ?? parent)}
                            </button>
                        }
                    />
                    {parent !== undefined && (
                        <button type="button" className="work-link h-7 px-1" onClick={() => setParent(undefined)}>
                            Top level
                        </button>
                    )}
                    {checked > 0 && (
                        <Checkbox
                            label={`Make the ${checked} checked lines too`}
                            checked={withChecked}
                            onCheckedChange={(next) => setWithChecked(next === true)}
                        />
                    )}
                </div>
                <PastePreview rows={made} format={parsed.format} />
                {parsed.problems.length > 0 && (
                    <ul className={`m-0 list-none p-0 text-xs ${toneClass("warn")}`}>
                        {parsed.problems.map((problem) => (
                            <li key={`${problem.line}-${problem.message}`}>
                                Line {problem.line}: {problem.message}
                            </li>
                        ))}
                    </ul>
                )}
                {failure !== undefined && <InlineError error={failure} className="m-0" />}
            </ModalBody>
            <ModalFooter
                hint={
                    <span className="text-xs text-muted-foreground" data-power-count="">
                        {project === "" && made.length > 0
                            ? "Pick a project first."
                            : made.length === 0
                              ? "Nothing to make yet; type or paste a list above."
                              : `${made.length} items on ${levels(made)} ${levels(made) === 1 ? "level" : "levels"}`}
                    </span>
                }
            >
                <Button variant="ghost" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button variant="primary" disabled={blocked} shortcut="⌘↵" onClick={() => void create()}>
                    {busy ? "Creating…" : made.length === 0 ? "Create" : `Create ${made.length} items`}
                </Button>
            </ModalFooter>
        </Modal>
    );
}

function PastePreview({ rows, format }: { rows: readonly PastedRow[]; format: "list" | "csv" }) {
    if (rows.length === 0) {
        return null;
    }

    return (
        <div className="flex flex-col gap-1">
            <p className="m-0 text-xs text-muted-foreground">
                {format === "csv" ? "Read as a CSV. This will be made:" : "This will be made:"}
            </p>
            <ol
                className="m-0 flex max-h-56 list-none flex-col overflow-auto rounded-md border border-border/70 p-1"
                aria-label="Items to make"
                data-power-preview=""
            >
                {rows.map((row) => {
                    const facts = [
                        row.type !== undefined ? typeFace(row.type).label : undefined,
                        ...row.tags.map((tag) => `#${tag}`),
                        row.due !== undefined ? `due ${formatDate(row.due, "day")}` : undefined,
                        row.estimate !== undefined ? `${row.estimate} h` : undefined,
                    ].filter((fact) => fact !== undefined);

                    return (
                        <li
                            key={`${row.line}-${row.title}`}
                            className="flex items-center gap-1.5 py-0.5 text-[0.8125rem]"
                            style={{ paddingInlineStart: `${row.depth * 1.25 + 0.25}rem` }}
                            data-depth={row.depth}
                        >
                            <LabelIcon kind="type" value={row.type ?? "task"} className="size-3.5 flex-none" />
                            <span className="min-w-0 truncate" title={row.title}>
                                {row.title}
                            </span>
                            {row.severity !== undefined && <LabelChip kind="severity" value={row.severity} />}
                            {facts.length > 0 && (
                                <span
                                    className="flex-none truncate text-xs text-muted-foreground"
                                    title={facts.join(" · ")}
                                >
                                    {facts.join(" · ")}
                                </span>
                            )}
                            {row.for !== undefined && (
                                <span className="flex flex-none items-center gap-1 text-xs text-muted-foreground">
                                    for <WorkerName who={row.for} />
                                </span>
                            )}
                        </li>
                    );
                })}
            </ol>
        </div>
    );
}
