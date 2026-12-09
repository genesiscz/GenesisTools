/**
 * A cell the person changes in place (M1-6): a press opens a small editor under the cell, and the change is one
 * `edit` of the store, shown in the row at once where the cached outline can show it, and taken back with Cmd Z.
 * The face of the value is the same as the read-only cell; an empty cell still takes a press.
 */
import { DateField, PersonPicker, TagPicker } from "@app/work/ui/components/pickers";
import { snoozeDay, waitAge, waitSaid, waitShort } from "@app/work/ui/features/detail/waits-model";
import { useGridContext } from "@app/work/ui/features/grid/context";
import { RegistryTagChip } from "@app/work/ui/features/tags/colors";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { assigneeText, type OutlinePatch, patchOutline } from "@app/work/ui/lib/outline";
import { severityFace, toneClass } from "@app/work/ui/lib/vocab";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { isOpenState, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { Check, Moon, Pencil } from "lucide-react";
import { type ReactNode, useState } from "react";

export type EditField = "severity" | "for" | "assignee" | "waiting" | "tags" | "due" | "estimate";

const FIELD_NAME: Record<EditField, string> = {
    severity: "severity",
    for: "who it is for",
    assignee: "assignee",
    waiting: "wait",
    tags: "tags",
    due: "due day",
    estimate: "estimate",
};

const MENU_ITEM =
    "flex h-7 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-[var(--work-wash)] focus-visible:bg-[var(--work-wash)] focus-visible:outline-none";

function today(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** The read-only face of a value. */
function Face({ field, node }: { field: EditField; node: OutlineNode }): ReactNode {
    if (field === "severity") {
        const face = severityFace(node.severity);

        if (face === undefined) {
            return null;
        }

        const Icon = face.icon;
        return (
            <span className="inline-flex min-w-0 items-center gap-1.5">
                <Icon className={cn("size-3.5 shrink-0", toneClass(face.tone))} />
                <span className="truncate">{face.label}</span>
            </span>
        );
    }

    if (field === "for") {
        return node.for === undefined ? null : <span className="min-w-0 truncate">{node.for}</span>;
    }

    if (field === "assignee") {
        return node.assignee === undefined ? null : (
            <span className="min-w-0 truncate" title={node.assignee}>
                {assigneeText(node.assignee)}
            </span>
        );
    }

    if (field === "waiting") {
        // A snooze is a wait on the owner until a day: it reads as the day the item comes back (w_5ijkz4x5).
        if (node.waiting?.until !== undefined) {
            return (
                <span className="flex min-w-0 items-center gap-1.5">
                    <Moon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 truncate">Snoozed until {snoozeDay(node.waiting.until)}</span>
                </span>
            );
        }

        return node.waiting === undefined ? null : (
            <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate">{waitShort(node.waiting)}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{waitAge(node.waiting.since)}</span>
            </span>
        );
    }

    if (field === "tags") {
        return node.tags.length === 0 ? null : (
            <span className={TAG_LINE} title={node.tags.join(", ")}>
                {node.tags.map((tag) => (
                    <RegistryTagChip key={tag} name={tag} className="min-w-0 max-w-full" />
                ))}
            </span>
        );
    }

    if (field === "due") {
        if (node.due === undefined) {
            return null;
        }

        const late = node.due < today() && isOpenState(node.state);
        return (
            <time dateTime={node.due} className={cn(late && "work-tone-warn")}>
                {formatDate(node.due, "day")}
            </time>
        );
    }

    return node.estimate === undefined ? null : <span className="tabular-nums">{node.estimate} h</span>;
}

/** What the trigger says to a screen reader and in its tooltip. */
function said(field: EditField, node: OutlineNode): string {
    switch (field) {
        case "severity":
            return severityFace(node.severity)?.label ?? "No severity";
        case "for":
            return node.for ?? "Nobody";
        case "assignee":
            return node.assignee ?? "Nobody assigned";
        case "waiting":
            return node.waiting === undefined
                ? "Not waiting"
                : node.waiting.until !== undefined
                  ? `Snoozed until ${snoozeDay(node.waiting.until)}`
                  : waitSaid(node.waiting);
        case "tags":
            return node.tags.length === 0 ? "No tags" : node.tags.join(", ");
        case "due":
            return node.due === undefined ? "No due day" : formatDate(node.due, "day");
        default:
            return node.estimate === undefined ? "No estimate" : `${node.estimate} hours`;
    }
}

/**
 * The chips of a tags cell on one line: a chip that does not fit wraps to a second line the cell hides, so no chip is
 * cut in the middle of a word, and the cell's title lists them all. A first chip wider than the cell ends in an
 * ellipsis.
 */
const TAG_LINE = "flex h-6 min-w-0 flex-wrap content-start items-center gap-1 overflow-hidden py-0.5";

/**
 * A tag chip of a row that filters (M3-18): a click keeps only rows with the tag, Cmd or Ctrl hides them. A second
 * click takes the filter away again.
 */
function FilterChip({ name, onFilter }: { name: string; onFilter: (tag: string, exclude: boolean) => void }) {
    return (
        <button
            type="button"
            className="min-w-0 max-w-full cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-vk-accent [&:hover>span]:border-foreground/50"
            title={`Show only items tagged ${name}. Cmd-click hides them.`}
            aria-label={`Filter by the tag ${name}`}
            data-tag-filter={name}
            onClick={(event) => {
                event.stopPropagation();
                onFilter(name, event.metaKey || event.ctrlKey);
            }}
        >
            <RegistryTagChip name={name} className="pointer-events-none max-w-full" />
        </button>
    );
}

export function EditCell({ field, node }: { field: EditField; node: OutlineNode }) {
    const [open, setOpen] = useState(false);
    const { onTagFilter } = useGridContext();

    // The project rows of the page across projects are no items.
    if (node.type === "project") {
        return null;
    }

    // Tags that filter on a click: the chips are their own buttons, and the rest of the cell (a pencil on hover)
    // opens the editor, as the t key does.
    if (field === "tags" && onTagFilter !== undefined && node.tags.length > 0) {
        return (
            <Popover open={open} onOpenChange={setOpen}>
                <span className="group/tags -mx-1 flex h-6 min-w-0 flex-1 items-center gap-1 px-1">
                    <span className={TAG_LINE} title={node.tags.join(", ")}>
                        {node.tags.map((tag) => (
                            <FilterChip key={tag} name={tag} onFilter={onTagFilter} />
                        ))}
                    </span>
                    <PopoverTrigger asChild>
                        <button
                            type="button"
                            className="flex h-6 min-w-5 flex-1 items-center justify-end rounded-sm text-vk-muted-foreground opacity-0 hover:bg-[var(--work-wash)] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-vk-accent group-hover/tags:opacity-100"
                            aria-label={`${said(field, node)}. Change the tags of ${node.title}`}
                            title="Change the tags"
                            data-edit={field}
                        >
                            <Pencil aria-hidden="true" className="size-3" />
                        </button>
                    </PopoverTrigger>
                </span>
                <PopoverContent align="start" side="bottom" sideOffset={4} className="w-72 p-2">
                    {open && <Editor field={field} node={node} onDone={() => setOpen(false)} />}
                </PopoverContent>
            </Popover>
        );
    }

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="-mx-1 flex h-6 min-w-0 flex-1 items-center rounded-sm px-1 text-start hover:bg-[var(--work-wash)] focus-visible:outline-2 focus-visible:outline-vk-accent"
                    aria-label={`${said(field, node)}. Change the ${FIELD_NAME[field]} of ${node.title}`}
                    title={`${said(field, node)}. Click to change it.`}
                    data-edit={field}
                >
                    <Face field={field} node={node} />
                </button>
            </PopoverTrigger>
            <PopoverContent
                align="start"
                side="bottom"
                sideOffset={4}
                className={field === "severity" ? "w-44 p-1" : "w-72 p-2"}
            >
                {open && <Editor field={field} node={node} onDone={() => setOpen(false)} />}
            </PopoverContent>
        </Popover>
    );
}

function Editor({ field, node, onDone }: { field: EditField; node: OutlineNode; onDone: () => void }) {
    const { reportError } = useGridContext();
    const edit = useWorkWrite("edit");

    const save = (params: Record<string, unknown>, patch?: OutlinePatch, close = true): void => {
        edit.mutate(
            {
                params: { ref: node.ref, ...params },
                call: { project: node.project },
                optimistic: patch === undefined ? undefined : (outline) => patchOutline(outline, [node.ref], patch),
            },
            { onError: reportError }
        );

        if (close) {
            onDone();
        }
    };

    if (field === "severity") {
        return (
            <ul aria-label="Severity">
                {SEVERITIES.map((severity) => {
                    const face = severityFace(severity);
                    const Icon = face?.icon;
                    return (
                        <li key={severity}>
                            <button
                                type="button"
                                className={MENU_ITEM}
                                aria-pressed={node.severity === severity}
                                onClick={() => save({ severity }, { severity })}
                            >
                                {Icon !== undefined && face !== undefined && (
                                    <Icon className={cn("size-3.5", toneClass(face.tone))} />
                                )}
                                <span className="flex-1">{face?.label ?? severity}</span>
                                {node.severity === severity && <Check aria-hidden="true" className="size-3.5" />}
                            </button>
                        </li>
                    );
                })}
                <li>
                    <button
                        type="button"
                        className={MENU_ITEM}
                        aria-pressed={node.severity === undefined}
                        onClick={() => save({ severity: null }, { severity: undefined })}
                    >
                        <span className="flex-1 text-muted-foreground">No severity</span>
                    </button>
                </li>
            </ul>
        );
    }

    if (field === "due") {
        return <DateField value={node.due} onChange={(due) => save({ due }, { due: due ?? undefined })} />;
    }

    if (field === "for") {
        return (
            <PersonPicker project={node.project} value={node.for} onChange={(person) => save({ for: person ?? "" })} />
        );
    }

    if (field === "assignee") {
        // Nobody clears it: an assignee, unlike "for", can be taken away.
        return (
            <PersonPicker
                project={node.project}
                value={node.assignee}
                onChange={(person) => save({ assignee: person }, { assignee: person ?? undefined })}
            />
        );
    }

    if (field === "waiting") {
        // A pick starts or moves the wait (an answer by default); Nobody ends it.
        return (
            <PersonPicker
                project={node.project}
                value={node.waiting?.who}
                onChange={(person) => save({ waitingFor: person })}
            />
        );
    }

    if (field === "tags") {
        // Each pick is one write, so the picker stays open for the next tag.
        return (
            <TagPicker
                project={node.project}
                value={node.tags}
                autoFocus
                onChange={(tags) => save({ tags }, undefined, false)}
            />
        );
    }

    return <EstimateField node={node} onSave={(estimate) => save({ estimate })} />;
}

function EstimateField({ node, onSave }: { node: OutlineNode; onSave: (hours: number | null) => void }) {
    const [typed, setTyped] = useState(node.estimate === undefined ? "" : String(node.estimate));
    const words = typed.trim();
    const hours = words === "" ? null : Number(words.replace(",", "."));
    const valid = hours === null || (Number.isFinite(hours) && hours >= 0);

    return (
        <form
            className="flex flex-col gap-1.5"
            onSubmit={(event) => {
                event.preventDefault();

                if (valid) {
                    onSave(hours);
                }
            }}
        >
            <label className="text-xs text-muted-foreground" htmlFor={`estimate-${node.key}`}>
                Hours. Empty clears it; Enter saves.
            </label>
            <input
                id={`estimate-${node.key}`}
                inputMode="decimal"
                // The person pressed the cell to type the hours.
                autoFocus
                value={typed}
                onChange={(event) => setTyped(event.currentTarget.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
            />
            {!valid && <p className="work-tone-warn text-xs">Not a number of hours</p>}
        </form>
    );
}
