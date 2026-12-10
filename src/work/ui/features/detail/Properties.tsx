/** The properties of an item: its type, severity, owner, tags, parent, dates and the facts the store keeps. */

import { ItemLink } from "@app/work/ui/components/ItemLink";
import { DateField, PersonPicker, TagPicker } from "@app/work/ui/components/pickers";
import { WorkerLink } from "@app/work/ui/features/overview/WorkerLink";
import { RegistryTagChip } from "@app/work/ui/features/tags/colors";
import type { WorkInput } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { assigneeText } from "@app/work/ui/lib/outline";
import { severityFace, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, type ItemType, isDerivedTag, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { workerLabel } from "@genesiscz/utils/work/row";
import { useQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { ChevronDown, Pencil, X } from "lucide-react";
import { type ReactElement, useMemo, useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { actorLabel, actorTitle, fieldRows, formatHours, parseHours, shortSha } from "./model";
import {
    AFFORDANCE,
    COMBO_CELL,
    InlineError,
    InlineText,
    PickerField,
    PropGroup,
    PropRow,
    VALUE_CELL,
    When,
} from "./parts";

type EditPatch = Omit<WorkInput<"edit">, "ref">;

const TYPE_OPTIONS = ITEM_TYPES.filter((type) => type !== "handoff").map((type) => ({
    value: type,
    label: typeFace(type).label,
}));
const SEVERITY_OPTIONS = SEVERITIES.map((severity) => ({
    value: severity,
    label: severityFace(severity)?.label ?? severity,
}));

/** The fields a spotted item carries, editable here. A bug or an incident lists the first three even when empty. */
const SPOTTED = [
    { key: "where", label: "Where", empty: "Add where it happens", multiline: false, recommended: true },
    { key: "why", label: "Why", empty: "Add why it matters", multiline: true, recommended: true },
    { key: "userSees", label: "What a user sees", empty: "Add what a user sees", multiline: true, recommended: true },
    { key: "cost", label: "Cost", empty: "Not judged", multiline: false, recommended: false },
    { key: "measured", label: "Measured", empty: "Nothing measured", multiline: false, recommended: false },
] as const;
const SPOTTED_KEYS = new Set<string>([...SPOTTED.map((field) => field.key), "production"]);
/** The title of the group of spotted facts: it names the type that asks for them, else plain "Facts". */
const FACTS_TITLE: Partial<Record<string, string>> = { bug: "Bug facts", incident: "Incident facts" };
const PRODUCTION_OPTIONS = [
    { value: "yes", label: "Yes, a live user can hit it" },
    { value: "no", label: "No" },
];

/** One edit of this item through the web door; a refusal throws the store's words to the control that asked. */
function useEdit(ref: string, project: string): (patch: EditPatch) => Promise<unknown> {
    const edit = useWorkWrite("edit");
    return (patch) => edit.mutateAsync({ params: { ref, ...patch }, call: { project } });
}

/** The hours its own log lines name (M3-6); 0 when none does. */
function spentHours(data: ShowResult): number {
    let total = 0;

    for (const change of data.log) {
        const hours = change.kind === "logged" ? (change.payload as { hours?: unknown }).hours : undefined;

        if (typeof hours === "number") {
            total += hours;
        }
    }

    return total;
}

export function Properties({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const spent = spentHours(data);
    const item = data.item;
    const save = useEdit(item.id, item.project);
    const [pickError, setPickError] = useState<{ field: string; error: unknown } | null>(null);
    const [pendingType, setPendingType] = useState<ItemType | null>(null);
    const pick = (field: string, patch: EditPatch): void => {
        setPickError(null);
        save(patch).catch((error: unknown) => setPickError({ field, error }));
    };
    const pickFailure = (field: string): unknown => (pickError?.field === field ? pickError.error : null);
    const below = data.rollup?.total ?? 0;
    const fields: Record<string, unknown> = { ...item.fields };
    const recommended = item.type === "bug" || item.type === "incident";

    const chooseType = (next: string): void => {
        const type = ITEM_TYPES.find((entry) => entry === next);

        if (type === undefined || type === item.type) {
            return;
        }

        // A change of a container's type changes what its children sit under, so it asks first.
        if (below > 0) {
            setPendingType(type);
            return;
        }

        pick("type", { type });
    };

    const facts = SPOTTED.filter((field) => fields[field.key] !== undefined || (recommended && field.recommended));
    const production = fields.production !== undefined || recommended;
    const others = fieldRows(item.fields).filter((row) => !SPOTTED_KEYS.has(row.key));
    const createdBy = [
        `by ${actorLabel(item.createdBy)}`,
        item.createdBy.branch !== null
            ? `${item.createdBy.branch}${item.createdBy.commitSha !== null ? ` @ ${shortSha(item.createdBy.commitSha)}` : ""}`
            : undefined,
    ]
        .filter((part) => part !== undefined)
        .join(" · ");

    return (
        // Small groups that read as one (the item, its people, its plan, the facts of a bug, its dates), each a grid of
        // label and value pairs. Two pairs a row once the section itself is 40rem wide (a container query): a wide side
        // panel or one column of a page; one pair a row in a side panel or beside the document. Pairs never cross a group.
        <div className="@container flex min-w-0 flex-col gap-5" data-section="properties">
            <PropGroup title="Item" group="item">
                <PropRow label="Type" field="type">
                    {item.type === "handoff" ? (
                        <span title="A handoff stays a handoff; make a new item instead.">
                            {typeFace(item.type).label}
                        </span>
                    ) : (
                        <Combobox
                            label="Type"
                            trigger="quiet"
                            className={COMBO_CELL}
                            value={item.type}
                            options={TYPE_OPTIONS}
                            onChange={chooseType}
                        />
                    )}
                    {pendingType !== null && (
                        <div
                            className="mt-1 flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
                            role="alertdialog"
                            aria-label="Change the type"
                        >
                            <p className="m-0 text-[0.8125rem]">
                                Change this {typeFace(item.type).label.toLowerCase()} to a{" "}
                                {typeFace(pendingType).label.toLowerCase()}? It has {data.children.length}{" "}
                                {data.children.length === 1 ? "child" : "children"} and {below}{" "}
                                {below === 1 ? "item" : "items"} below it. They stay under it.
                            </p>
                            <div className="flex gap-2">
                                <Button
                                    size="sm"
                                    variant="primary"
                                    onClick={() => {
                                        pick("type", { type: pendingType });
                                        setPendingType(null);
                                    }}
                                >
                                    Change the type
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => setPendingType(null)}>
                                    Cancel
                                </Button>
                            </div>
                        </div>
                    )}
                    <InlineError error={pickFailure("type")} />
                </PropRow>
                <PropRow label="Severity" field="severity">
                    <Combobox
                        label="Severity"
                        trigger="quiet"
                        className={COMBO_CELL}
                        placeholder="Not judged"
                        value={item.severity ?? ""}
                        options={SEVERITY_OPTIONS}
                        onChange={(next) =>
                            pick("severity", { severity: SEVERITIES.find((severity) => severity === next) })
                        }
                    />
                    <InlineError error={pickFailure("severity")} />
                </PropRow>
                <PropRow label="Project" field="project">
                    <ProjectField data={data} />
                </PropRow>
                <PropRow label="Parent" field="parent">
                    <ParentField data={data} save={save} onOpenItem={onOpenItem} />
                </PropRow>
                <PropRow label="Tags" field="tags">
                    <TagField data={data} onSave={(tags) => pick("tags", { tags })} />
                    <InlineError error={pickFailure("tags")} />
                </PropRow>
            </PropGroup>
            <PropGroup title="People" group="people">
                <PropRow label="For" field="for">
                    <PickerField
                        label="For"
                        shown={item.for ?? <span className="text-muted-foreground">Nobody named</span>}
                    >
                        {(close) => (
                            <PersonPicker
                                project={item.project}
                                value={item.for}
                                onChange={(next) => {
                                    close();

                                    if ((next ?? undefined) !== item.for) {
                                        pick("for", { for: next ?? "" });
                                    }
                                }}
                            />
                        )}
                    </PickerField>
                    <InlineError error={pickFailure("for")} />
                </PropRow>
                <PropRow label="Assignee" field="fields.assignee">
                    <PickerField
                        label="Assignee"
                        shown={
                            item.fields.assignee !== undefined ? (
                                <span title={item.fields.assignee}>{assigneeText(item.fields.assignee)}</span>
                            ) : (
                                <span className="text-muted-foreground">Nobody assigned</span>
                            )
                        }
                    >
                        {(close) => (
                            <PersonPicker
                                project={item.project}
                                value={item.fields.assignee}
                                onChange={(next) => {
                                    close();

                                    // Nobody clears it; the worker is who claims it, the assignee who should.
                                    if ((next ?? undefined) !== item.fields.assignee) {
                                        pick("assignee", { assignee: next });
                                    }
                                }}
                            />
                        )}
                    </PickerField>
                    <InlineError error={pickFailure("assignee")} />
                </PropRow>
                <PropRow label="Worker" field="worker">
                    {item.worker === undefined ? (
                        <span className="text-muted-foreground">Nobody claimed it</span>
                    ) : (
                        <span title={actorTitle(item.worker)}>
                            <WorkerLink worker={workerLabel(item.worker) ?? actorLabel(item.worker)}>
                                {actorLabel(item.worker)}
                            </WorkerLink>
                            {item.worker.model !== null && (
                                <span className="text-muted-foreground"> · {item.worker.model}</span>
                            )}
                        </span>
                    )}
                </PropRow>
            </PropGroup>
            <PropGroup title="Plan" group="plan">
                {(["start", "due"] as const).map((key) => (
                    <PropRow key={key} label={key === "start" ? "Start" : "Due"} field={key}>
                        <PickerField
                            label={key === "start" ? "Start" : "Due"}
                            shown={
                                item.fields[key] !== undefined ? (
                                    <time dateTime={item.fields[key]}>{formatDate(item.fields[key], "day")}</time>
                                ) : (
                                    <span className="text-muted-foreground">
                                        {key === "start" ? "No start day" : "No due day"}
                                    </span>
                                )
                            }
                        >
                            {(close) => (
                                <DateField
                                    value={item.fields[key]}
                                    onChange={(next) => {
                                        close();
                                        pick(key, key === "start" ? { start: next } : { due: next });
                                    }}
                                />
                            )}
                        </PickerField>
                        <InlineError error={pickFailure(key)} />
                    </PropRow>
                ))}
                <PropRow label="Estimate" field="estimate">
                    <InlineText
                        cell
                        label="Estimate, in hours or minutes"
                        value={item.fields.estimate === undefined ? "" : formatHours(item.fields.estimate)}
                        placeholder="Not estimated"
                        note={<p className="mt-1 text-xs text-muted-foreground">For example 1.5h, 90m or 1h 30m</p>}
                        onSave={async (next) => {
                            const hours = parseHours(next);

                            if (hours === undefined) {
                                throw new Error("Write hours or minutes, for example 1.5h or 90m.");
                            }

                            return save({ estimate: hours });
                        }}
                    />
                </PropRow>
                {spent > 0 && (
                    <PropRow label="Hours spent" field="spent">
                        <span
                            className="tabular-nums"
                            title="The hours its log lines name; log an attempt with hours to add to it."
                            data-hours-spent
                        >
                            {formatHours(spent)}
                            {item.fields.estimate !== undefined && (
                                <span className="text-muted-foreground">
                                    {" "}
                                    · {formatHours(Math.max(item.fields.estimate - spent, 0))} left
                                </span>
                            )}
                        </span>
                    </PropRow>
                )}
            </PropGroup>
            {(facts.length > 0 || production) && (
                <PropGroup title={FACTS_TITLE[item.type] ?? "Facts"} group="facts">
                    {facts.map((field) => (
                        <PropRow key={field.key} label={field.label} field={`fields.${field.key}`}>
                            <InlineText
                                cell
                                label={field.label}
                                multiline={field.multiline}
                                value={typeof fields[field.key] === "string" ? String(fields[field.key]) : ""}
                                placeholder={field.empty}
                                onSave={(next) => save({ [field.key]: next.length > 0 ? next : null })}
                            />
                        </PropRow>
                    ))}
                    {production && (
                        <PropRow label="In production" field="fields.production">
                            <Combobox
                                label="In production"
                                trigger="quiet"
                                className={COMBO_CELL}
                                placeholder="Not known"
                                value={fields.production === true ? "yes" : fields.production === false ? "no" : ""}
                                options={PRODUCTION_OPTIONS}
                                onChange={(next) => pick("production", { production: next === "yes" })}
                            />
                            <InlineError error={pickFailure("production")} />
                        </PropRow>
                    )}
                </PropGroup>
            )}
            {others.length > 0 && (
                <PropGroup title="Other fields" group="other">
                    {others.map((row) => (
                        <PropRow key={row.key} label={row.label} field={`fields.${row.key}`}>
                            <span className="whitespace-pre-wrap">{row.value}</span>
                        </PropRow>
                    ))}
                </PropGroup>
            )}
            <PropGroup title="Dates" group="dates" quiet>
                <PropRow label="Created" field="createdTs">
                    <span className="block whitespace-nowrap">
                        <When ts={item.createdTs} />
                    </span>
                    {/* Who made it on its own quiet line, cut with the whole text as its title: the date stays one line. */}
                    <span
                        className="block truncate text-xs"
                        title={[actorTitle(item.createdBy), createdBy].filter(Boolean).join(", ")}
                    >
                        {createdBy}
                    </span>
                </PropRow>
                <PropRow label="Updated" field="updatedTs">
                    <span className="whitespace-nowrap">
                        <When ts={item.updatedTs} />
                    </span>
                </PropRow>
                {item.closedTs !== undefined && (
                    <PropRow label="Closed" field="closedTs">
                        <span className="whitespace-nowrap">
                            <When ts={item.closedTs} />
                        </span>
                    </PropRow>
                )}
            </PropGroup>
        </div>
    );
}

/** The tags as chips; a press opens the tag picker. Tags the store sets from the state stay as they are. */
function TagField({ data, onSave }: { data: ShowResult; onSave: (tags: string[]) => void }) {
    const item = data.item;
    const derived = item.tags.filter((tag) => isDerivedTag(tag));
    const own = item.tags.filter((tag) => !isDerivedTag(tag));

    return (
        <PickerField
            label="Tags"
            width="w-80"
            shown={
                item.tags.length === 0 ? (
                    <span className="text-muted-foreground">No tags</span>
                ) : (
                    <span className="inline-flex flex-wrap items-center gap-1">
                        {item.tags.map((tag) => (
                            <RegistryTagChip key={tag} name={tag} />
                        ))}
                    </span>
                )
            }
        >
            {() => (
                <>
                    <TagPicker
                        project={item.project}
                        value={own}
                        autoFocus
                        onChange={(next) => onSave([...derived, ...next])}
                    />
                    {derived.length > 0 && (
                        <p className="m-0 px-1 text-xs text-muted-foreground">
                            {derived.join(", ")}: the store sets {derived.length === 1 ? "this tag" : "these tags"} from
                            the state.
                        </p>
                    )}
                </>
            )}
        </PickerField>
    );
}

/**
 * The project as a picker: a pick of another project asks to move the item with everything below it there, so the move
 * sits with the value it changes instead of on a row of its own.
 */
function ProjectField({ data }: { data: ShowResult }) {
    const item = data.item;
    const projects = useQuery(workQuery("projects", {}));
    const move = useWorkWrite("move");
    const [target, setTarget] = useState<string | null>(null);
    const below = data.rollup?.total ?? 0;
    const names = projects.data ?? [];
    const options = (names.includes(item.project) ? names : [item.project, ...names]).map((name) => ({
        value: name,
        label: name,
    }));

    return (
        <div className="flex min-w-0 flex-col gap-1">
            <Combobox
                label="Project; pick another to move it there"
                trigger="quiet"
                className={COMBO_CELL}
                value={item.project}
                options={options}
                note={
                    below > 0
                        ? `Another project moves it there with the ${below} ${below === 1 ? "item" : "items"} below it.`
                        : "Another project moves it there."
                }
                onChange={(next) => {
                    if (next !== "" && next !== item.project) {
                        setTarget(next);
                    }
                }}
            />
            {target !== null && (
                <div
                    className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
                    role="alertdialog"
                    aria-label="Move to another project"
                >
                    <p className="m-0 text-[0.8125rem]">
                        Move it to {target}
                        {below > 0 ? ` with the ${below} ${below === 1 ? "item" : "items"} below it` : ""}? Its ref
                        stays the same.
                    </p>
                    <div className="flex gap-2">
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={move.isPending}
                            onClick={() => {
                                move.mutate(
                                    { params: { ref: item.id, project: target }, call: { project: item.project } },
                                    { onSuccess: () => setTarget(null) }
                                );
                            }}
                        >
                            Move
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setTarget(null)}>
                            Cancel
                        </Button>
                    </div>
                </div>
            )}
            <InlineError error={move.error} />
        </div>
    );
}

/**
 * The parent's link fills its cell. Where a mouse points, the two buttons lie over the cell's end, so the last 5 rem of
 * the title fade out while they show; a touch screen keeps them beside the title.
 */
const PARENT_LINK =
    "min-w-0 flex-1 truncate text-start hover:underline pointer-fine:group-focus-within:[mask-image:linear-gradient(to_left,transparent_3.5rem,black_5rem)] pointer-fine:group-hover:[mask-image:linear-gradient(to_left,transparent_3.5rem,black_5rem)]";

/**
 * The parent: a link that opens it, with Change and Remove at the end of the cell on hover and keyboard focus; with no
 * parent, the cell itself opens the picker. Every state keeps the row as tall as the others.
 */
function ParentField({
    data,
    save,
    onOpenItem,
}: {
    data: ShowResult;
    save: (patch: EditPatch) => Promise<unknown>;
    onOpenItem: (ref: string) => void;
}) {
    const item = data.item;
    const parent = data.refs.out.find((ref) => ref.kind === "parent")?.to;
    const parentRow = data.ancestors.find((row) => row.ref === parent);
    const [picking, setPicking] = useState(false);
    const [error, setError] = useState<unknown>(null);
    // Everything below the item, read when the picker opens: none of it can become the parent.
    const below = useQuery({
        ...workQuery("outline", { project: item.project, root: item.id, closed: true, depth: 32, limit: 20000 }),
        enabled: picking,
    });
    const blocked = useMemo(
        () => new Set([item.id, ...(below.data?.nodes ?? []).map((node) => node.ref)]),
        [item.id, below.data]
    );
    const picker = (trigger: ReactElement) => (
        <ItemPicker
            label="Choose the parent"
            project={item.project}
            trigger={trigger}
            blocked={blocked}
            blockedNote="This item or below it"
            ready={below.isSuccess}
            onOpenChange={setPicking}
            onPick={(ref) => save({ parent: ref })}
        />
    );

    return (
        <div className="flex min-w-0 flex-col gap-1">
            {parent === undefined ? (
                picker(
                    <button type="button" className={VALUE_CELL} aria-label="Parent: none. Choose the parent">
                        <span className="min-w-0 flex-1 text-muted-foreground">No parent</span>
                        <ChevronDown className={AFFORDANCE} aria-hidden="true" />
                    </button>
                )
            ) : (
                <div className="group relative flex min-w-0 items-center gap-1">
                    <ItemLink itemRef={parent} onOpen={onOpenItem} className={PARENT_LINK} data-peek-ref={parent}>
                        <span className="work-ref me-1">{parent}</span>
                        <span className="sr-only">, </span>
                        {parentRow?.title}
                    </ItemLink>
                    {/* The two buttons lie over the end of the cell, so the title keeps the whole cell at rest; on hover or
                        focus they show and the title fades out under them. A touch screen shows them beside the title. */}
                    <span className="-translate-y-1/2 absolute end-0 top-1/2 flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 motion-reduce:transition-none pointer-coarse:static pointer-coarse:-my-1 pointer-coarse:translate-y-0 pointer-coarse:opacity-100">
                        {picker(
                            <IconButton
                                size="sm"
                                aria-label="Change the parent"
                                icon={<Pencil className="size-3.5" />}
                            />
                        )}
                        <IconButton
                            size="sm"
                            aria-label="Remove the parent"
                            icon={<X className="size-3.5" />}
                            onClick={() => {
                                setError(null);
                                save({ parent: null }).catch((failure: unknown) => setError(failure));
                            }}
                        />
                    </span>
                </div>
            )}
            <InlineError error={error ?? (below.isError ? below.error : null)} />
        </div>
    );
}
