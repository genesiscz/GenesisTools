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
import { Button } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { useMemo, useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { actorLabel, actorTitle, fieldRows, formatHours, parseHours, shortSha } from "./model";
import { InlineError, InlineText, PickerField, PropRow, When } from "./parts";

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

    return (
        // Two pairs a row once the section itself is 40rem wide (a container query): a wide side panel or one column of a
        // page; one pair a row in a side panel or beside the document.
        <div className="@container min-w-0">
            <dl
                className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-baseline gap-x-3 @min-[40rem]:grid-cols-[7.5rem_minmax(0,1fr)_7.5rem_minmax(0,1fr)] @min-[40rem]:gap-x-5"
                data-section="properties"
            >
                <PropRow label="Type" field="type">
                    {item.type === "handoff" ? (
                        <span title="A handoff stays a handoff; make a new item instead.">
                            {typeFace(item.type).label}
                        </span>
                    ) : (
                        <Combobox
                            label="Type"
                            trigger="quiet"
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
                        placeholder="Not judged"
                        value={item.severity ?? ""}
                        options={SEVERITY_OPTIONS}
                        onChange={(next) =>
                            pick("severity", { severity: SEVERITIES.find((severity) => severity === next) })
                        }
                    />
                    <InlineError error={pickFailure("severity")} />
                </PropRow>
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
                <PropRow label="Tags" field="tags">
                    <TagField data={data} onSave={(tags) => pick("tags", { tags })} />
                    <InlineError error={pickFailure("tags")} />
                </PropRow>
                <PropRow label="Parent" field="parent">
                    <ParentField data={data} save={save} onOpenItem={onOpenItem} />
                </PropRow>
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
                <PropRow label="Project" field="project">
                    <ProjectField data={data} />
                </PropRow>
                <PropRow label="Created" field="createdTs">
                    <When ts={item.createdTs} />
                    <span className="text-muted-foreground" title={actorTitle(item.createdBy)}>
                        {" "}
                        by {actorLabel(item.createdBy)}
                    </span>
                    {item.createdBy.branch !== null && (
                        <span className="work-ref">
                            {" "}
                            · {item.createdBy.branch}
                            {item.createdBy.commitSha !== null ? ` @ ${shortSha(item.createdBy.commitSha)}` : ""}
                        </span>
                    )}
                </PropRow>
                <PropRow label="Updated" field="updatedTs">
                    <When ts={item.updatedTs} />
                </PropRow>
                {item.closedTs !== undefined && (
                    <PropRow label="Closed" field="closedTs">
                        <When ts={item.closedTs} />
                    </PropRow>
                )}
                {SPOTTED.filter((field) => fields[field.key] !== undefined || (recommended && field.recommended)).map(
                    (field) => (
                        <PropRow key={field.key} label={field.label} field={`fields.${field.key}`}>
                            <InlineText
                                label={field.label}
                                multiline={field.multiline}
                                value={typeof fields[field.key] === "string" ? String(fields[field.key]) : ""}
                                placeholder={field.empty}
                                onSave={(next) => save({ [field.key]: next.length > 0 ? next : null })}
                            />
                        </PropRow>
                    )
                )}
                {(fields.production !== undefined || recommended) && (
                    <PropRow label="In production" field="fields.production">
                        <Combobox
                            label="In production"
                            trigger="quiet"
                            placeholder="Not known"
                            value={fields.production === true ? "yes" : fields.production === false ? "no" : ""}
                            options={PRODUCTION_OPTIONS}
                            onChange={(next) => pick("production", { production: next === "yes" })}
                        />
                        <InlineError error={pickFailure("production")} />
                    </PropRow>
                )}
                {fieldRows(item.fields)
                    .filter((row) => !SPOTTED_KEYS.has(row.key))
                    .map((row) => (
                        <PropRow key={row.key} label={row.label} field={`fields.${row.key}`}>
                            <span className="whitespace-pre-wrap">{row.value}</span>
                        </PropRow>
                    ))}
            </dl>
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

/** The project, and a move of the item with everything below it into another project. */
function ProjectField({ data }: { data: ShowResult }) {
    const item = data.item;
    const projects = useQuery(workQuery("projects", {}));
    const move = useWorkWrite("move");
    const [target, setTarget] = useState<string | null>(null);
    const below = data.rollup?.total ?? 0;
    const options = (projects.data ?? [])
        .filter((name) => name !== item.project)
        .map((name) => ({ value: name, label: name }));

    return (
        <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
                <span>{item.project}</span>
                {options.length > 0 && (
                    <Combobox
                        label="Move to another project"
                        trigger="quiet"
                        placeholder="Move to…"
                        value={target ?? ""}
                        options={options}
                        onChange={(next) => setTarget(next)}
                    />
                )}
            </div>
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

    return (
        <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
                {parent === undefined ? (
                    <span className="text-muted-foreground">No parent</span>
                ) : (
                    <ItemLink
                        itemRef={parent}
                        onOpen={onOpenItem}
                        className="min-w-0 truncate text-start hover:underline"
                        data-peek-ref={parent}
                    >
                        <span className="work-ref me-1">{parent}</span>
                        <span className="sr-only">, </span>
                        {parentRow?.title}
                    </ItemLink>
                )}
                <ItemPicker
                    label="Choose the parent"
                    project={item.project}
                    trigger={
                        <Button size="sm" variant="ghost">
                            {parent === undefined ? "Set" : "Change"}
                        </Button>
                    }
                    blocked={blocked}
                    blockedNote="This item or below it"
                    ready={below.isSuccess}
                    onOpenChange={setPicking}
                    onPick={(ref) => save({ parent: ref })}
                />
                {parent !== undefined && (
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                            setError(null);
                            save({ parent: null }).catch((failure: unknown) => setError(failure));
                        }}
                    >
                        Remove
                    </Button>
                )}
            </div>
            <InlineError error={error ?? (below.isError ? below.error : null)} />
        </div>
    );
}
