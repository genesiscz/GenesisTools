/** The properties of an item: its type, severity, owner, tags, parent, dates and the facts the store keeps. */

import { BackendLink } from "@app/work/ui/components/BackendLink";
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LabelChip, LabelField, LabelIcon } from "@app/work/ui/components/LabelChip";
import { DateField, GiveToSession, PersonPicker, TagPicker } from "@app/work/ui/components/pickers";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { RegistryTagChip } from "@app/work/ui/features/tags/colors";
import type { WorkInput } from "@app/work/ui/lib/api";
import { backendTarget } from "@app/work/ui/lib/backend-links";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { severityFace, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, type ItemType, isDerivedTag, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { ChevronDown, ExternalLink, Pencil, X } from "lucide-react";
import { Children, type ReactElement, type ReactNode, useMemo, useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { actorLabel, actorTitle, fieldRows, formatHours, parseHours, shortSha } from "./model";
import {
    AFFORDANCE,
    CHIP,
    ChipWords,
    COMBO_CELL,
    InlineText,
    PickerField,
    PropGroup,
    PropRow,
    VALUE_CELL,
} from "./parts";

type EditPatch = Omit<WorkInput<"edit">, "ref">;

const TYPE_OPTIONS = ITEM_TYPES.filter((type) => type !== "handoff").map((type) => ({
    value: type,
    label: typeFace(type).label,
    lead: <LabelIcon kind="type" value={type} />,
}));
const SEVERITY_OPTIONS = SEVERITIES.map((severity) => ({
    value: severity,
    label: severityFace(severity)?.label ?? severity,
    lead: <LabelIcon kind="severity" value={severity} />,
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

/** "all": every row (the side panel and the dialog). The page splits them: "rail" beside, "facts" in the main column. */
export function Properties({
    data,
    onOpenItem,
    variant = "all",
}: {
    data: ShowResult;
    onOpenItem: (ref: string) => void;
    variant?: "all" | "rail" | "facts";
}) {
    const spent = spentHours(data);
    const item = data.item;
    const save = useEdit(item.id, item.project);
    const time = useWorkSettings(item.project).settings.time;
    const [pickError, setPickError] = useState<{ field: string; error: unknown; patch: EditPatch } | null>(null);
    const [pendingType, setPendingType] = useState<ItemType | null>(null);
    const pick = (field: string, patch: EditPatch): void => {
        setPickError(null);
        save(patch).catch((error: unknown) => setPickError({ field, error, patch }));
    };
    const pickFailure = (field: string): unknown => (pickError?.field === field ? pickError.error : null);
    // The same pick again, from the failure's own line.
    const pickRetry = (field: string): (() => void) | undefined =>
        pickError?.field === field ? () => pick(field, pickError.patch) : undefined;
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
    const whereIsPath =
        typeof fields.where === "string" && backendTarget(fields.where, { relative: true }).kind === "path";
    const production = fields.production !== undefined || recommended;
    const others = fieldRows(item.fields).filter((row) => !SPOTTED_KEYS.has(row.key));
    // Where it was made: the branch and the commit, beside the name of who made it.
    const createdWhere =
        item.createdBy.branch !== null
            ? `${item.createdBy.branch}${item.createdBy.commitSha !== null ? ` @ ${shortSha(item.createdBy.commitSha)}` : ""}`
            : undefined;
    const createdBy = [`by ${actorLabel(item.createdBy)}`, createdWhere]
        .filter((part) => part !== undefined)
        .join(" · ");

    const rail = variant === "rail";
    const chips: ReactNode[] = [];
    // In the page's rail a property with no value is a "+ name" chip in one line at the end, never a row of its own.
    const prop = (label: string, field: string, empty: boolean, content: (chip: boolean) => ReactNode): ReactNode => {
        if (rail && empty) {
            chips.push(
                <div key={field} className="min-w-0 has-[input,textarea]:w-full" data-field={field} data-chip="">
                    {content(true)}
                </div>
            );
            return null;
        }

        return (
            <PropRow key={field} label={label} field={field}>
                {content(false)}
            </PropRow>
        );
    };
    const filled = (value: unknown): boolean => value !== undefined && value !== "";
    // The main column of the page shows the filled facts, its rail the empty ones; the other hosts show them all.
    const showsFact = (value: unknown): boolean => variant === "all" || (variant === "facts") === filled(value);
    const factsGroup = (facts.length > 0 || production) && (
        <Group title={FACTS_TITLE[item.type] ?? "Facts"} group="facts">
            {facts
                .filter((field) => showsFact(fields[field.key]))
                .map((field) =>
                    prop(field.label, `fields.${field.key}`, !filled(fields[field.key]), (chip) => (
                        <>
                            <div className="flex min-w-0 items-center gap-1">
                                <div className="min-w-0 flex-1">
                                    <InlineText
                                        cell
                                        label={field.label}
                                        chip={chip ? field.label : undefined}
                                        multiline={field.multiline}
                                        value={typeof fields[field.key] === "string" ? String(fields[field.key]) : ""}
                                        placeholder={field.empty}
                                        onSave={(next) => save({ [field.key]: next.length > 0 ? next : null })}
                                    />
                                </div>
                                {/* A press on the value edits it, so the file it names opens from a mark of its own. */}
                                {field.key === "where" && whereIsPath && typeof fields.where === "string" && (
                                    <BackendLink
                                        target={fields.where}
                                        relative
                                        label={`Open ${fields.where}`}
                                        className="work-glyph flex-none rounded text-muted-foreground hover:text-foreground"
                                    >
                                        <ExternalLink className="size-3.5" aria-hidden="true" />
                                    </BackendLink>
                                )}
                            </div>
                        </>
                    ))
                )}
            {production &&
                showsFact(fields.production) &&
                prop("In production", "fields.production", fields.production === undefined, (chip) => (
                    <>
                        <Combobox
                            label="In production"
                            trigger="quiet"
                            className={chip ? `${CHIP} h-auto text-xs! leading-5!` : COMBO_CELL}
                            placeholder="Not known"
                            renderValue={chip ? () => <ChipWords name="In production" /> : undefined}
                            value={fields.production === true ? "yes" : fields.production === false ? "no" : ""}
                            options={PRODUCTION_OPTIONS}
                            onChange={(next) => pick("production", { production: next === "yes" })}
                        />
                        <InlineError
                            typed={false}
                            error={pickFailure("production")}
                            onRetry={pickRetry("production")}
                        />
                    </>
                ))}
        </Group>
    );

    if (variant === "facts") {
        return factsGroup ? (
            <div
                className="@container flex min-w-0 flex-col [&_dl]:grid-cols-[6rem_minmax(0,1fr)]!"
                data-section="facts"
            >
                {factsGroup}
            </div>
        ) : null;
    }

    return (
        // Small groups that read as one (the item, its people, its plan, the facts of a bug, its dates), each a grid of
        // label and value pairs. Two pairs a row once the section itself is 40rem wide (a container query): a wide side
        // panel or one column of a page; one pair a row in a side panel or beside the document. Pairs never cross a group.
        <div className="@container flex min-w-0 flex-col gap-5" data-section="properties">
            <Group title="Item" group="item">
                {prop("Type", "type", false, () => (
                    <>
                        <LabelField kind="type" value={item.type}>
                            {item.type === "handoff" ? (
                                <span title="A handoff stays a handoff; make a new item instead.">
                                    <LabelChip kind="type" value={item.type} />
                                </span>
                            ) : (
                                <Combobox
                                    label="Type"
                                    trigger="quiet"
                                    className={COMBO_CELL}
                                    value={item.type}
                                    options={TYPE_OPTIONS}
                                    renderValue={() => <LabelChip kind="type" value={item.type} />}
                                    onChange={chooseType}
                                />
                            )}
                        </LabelField>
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
                        <InlineError typed={false} error={pickFailure("type")} onRetry={pickRetry("type")} />
                    </>
                ))}
                {prop("Severity", "severity", item.severity === undefined, (chip) => (
                    <>
                        <LabelField kind="severity" value={item.severity}>
                            <Combobox
                                label="Severity"
                                trigger="quiet"
                                className={chip ? `${CHIP} h-auto text-xs!` : COMBO_CELL}
                                placeholder="Not judged"
                                value={item.severity ?? ""}
                                options={SEVERITY_OPTIONS}
                                renderValue={(_, value) =>
                                    value === "" && chip ? (
                                        <ChipWords name="Severity" />
                                    ) : value === "" ? (
                                        <span className="min-w-0 truncate">Not judged</span>
                                    ) : (
                                        <LabelChip kind="severity" value={value} />
                                    )
                                }
                                onChange={(next) =>
                                    pick("severity", { severity: SEVERITIES.find((severity) => severity === next) })
                                }
                            />
                        </LabelField>
                        <InlineError typed={false} error={pickFailure("severity")} onRetry={pickRetry("severity")} />
                    </>
                ))}
                {prop("Project", "project", false, () => (
                    <>
                        <ProjectField data={data} />
                    </>
                ))}
                {prop("Parent", "parent", !data.refs.out.some((ref) => ref.kind === "parent"), (chip) => (
                    <>
                        <ParentField data={data} save={save} onOpenItem={onOpenItem} chip={chip} />
                    </>
                ))}
                {prop("Tags", "tags", item.tags.length === 0, (chip) => (
                    <>
                        <TagField data={data} onSave={(tags) => pick("tags", { tags })} chip={chip} />
                        <InlineError typed={false} error={pickFailure("tags")} onRetry={pickRetry("tags")} />
                    </>
                ))}
            </Group>
            <Group title="People" group="people">
                {prop("For", "for", !item.for, (chip) => (
                    <>
                        <PickerField
                            label="For"
                            width="w-96"
                            chip={chip ? "For" : undefined}
                            shown={
                                item.for !== undefined && item.for !== "" ? (
                                    <WorkerName who={item.for} />
                                ) : (
                                    <span className="text-muted-foreground">Nobody named</span>
                                )
                            }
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
                        <InlineError typed={false} error={pickFailure("for")} onRetry={pickRetry("for")} />
                    </>
                ))}
                {prop("Assignee", "fields.assignee", item.fields.assignee === undefined, (chip) => (
                    <>
                        <PickerField
                            label="Assignee"
                            width="w-96"
                            chip={chip ? "Assignee" : undefined}
                            shown={
                                item.fields.assignee !== undefined ? (
                                    <WorkerName who={item.fields.assignee} />
                                ) : (
                                    <span className="text-muted-foreground">Nobody assigned</span>
                                )
                            }
                        >
                            {(close) => (
                                <PersonPicker
                                    project={item.project}
                                    value={item.fields.assignee}
                                    sessionAs="id"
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
                        <InlineError typed={false} error={pickFailure("assignee")} onRetry={pickRetry("assignee")} />
                    </>
                ))}
                {!(rail && item.worker === undefined) &&
                    prop("Worker", "worker", false, () => (
                        <>
                            <span className="flex min-w-0 items-center gap-1">
                                {item.worker === undefined ? (
                                    <span className="min-w-0 flex-1 text-muted-foreground">Nobody claimed it</span>
                                ) : (
                                    <WorkerName who={item.worker} link copy model className="flex-1" />
                                )}
                                {/* Point 6: give the item to a session; that sets the assignee, it never fakes a claim. */}
                                <GiveToSession
                                    project={item.project}
                                    assignee={item.fields.assignee}
                                    onGive={(sessionId) => pick("assignee", { assignee: sessionId })}
                                />
                            </span>
                        </>
                    ))}
            </Group>
            <Group title="Plan" group="plan">
                {(["start", "due"] as const).map((key) =>
                    prop(key === "start" ? "Start" : "Due", key, item.fields[key] === undefined, (chip) => (
                        <>
                            <PickerField
                                label={key === "start" ? "Start" : "Due"}
                                chip={chip ? (key === "start" ? "Start day" : "Due day") : undefined}
                                shown={
                                    item.fields[key] !== undefined ? (
                                        <TimeCell
                                            at={item.fields[key]}
                                            kind={key}
                                            state={item.state}
                                            options={time}
                                            room="row"
                                        />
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
                            <InlineError typed={false} error={pickFailure(key)} onRetry={pickRetry(key)} />
                        </>
                    ))
                )}
                {prop("Estimate", "estimate", item.fields.estimate === undefined, (chip) => (
                    <>
                        <InlineText
                            cell
                            label="Estimate, in hours or minutes"
                            chip={chip ? "Estimate" : undefined}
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
                    </>
                ))}
                {spent > 0 &&
                    prop("Hours spent", "spent", false, () => (
                        <>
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
                        </>
                    ))}
            </Group>
            {factsGroup}
            {others.length > 0 && (
                <Group title="Other fields" group="other">
                    {others.map((row) =>
                        prop(row.label, `fields.${row.key}`, false, () => (
                            <>
                                <span className="whitespace-pre-wrap">{row.value}</span>
                            </>
                        ))
                    )}
                </Group>
            )}
            <Group title="Dates" group="dates" quiet>
                {prop("Created", "createdTs", false, () => (
                    <>
                        <span className="block whitespace-nowrap">
                            <TimeCell
                                at={item.createdTs}
                                kind="created"
                                state={item.state}
                                options={time}
                                room="row"
                                className="work-ref"
                            />
                        </span>
                        {/* Who made it on its own quiet line, cut with the whole text as its title: the date stays one line. */}
                        <span
                            className="flex min-w-0 items-center gap-1 text-xs"
                            title={[actorTitle(item.createdBy), createdBy].filter(Boolean).join(", ")}
                        >
                            <span className="flex-none">by</span>
                            <WorkerName who={actorLabel(item.createdBy)} copy className="min-w-0" />
                            {/* Where it was made is context: it gives way before the name does (Y-05). */}
                            {createdWhere !== undefined && (
                                <span className="min-w-0 shrink-[100] truncate">· {createdWhere}</span>
                            )}
                        </span>
                    </>
                ))}
                {prop("Updated", "updatedTs", false, () => (
                    <>
                        <span className="whitespace-nowrap">
                            <TimeCell
                                at={item.updatedTs}
                                kind="updated"
                                state={item.state}
                                options={time}
                                room="row"
                                className="work-ref"
                            />
                        </span>
                    </>
                ))}
                {item.closedTs !== undefined &&
                    prop("Closed", "closedTs", false, () => (
                        <>
                            <span className="whitespace-nowrap">
                                <TimeCell
                                    at={item.closedTs}
                                    kind="closed"
                                    state={item.state}
                                    options={time}
                                    room="row"
                                    className="work-ref"
                                />
                            </span>
                        </>
                    ))}
            </Group>
            {chips.length > 0 && (
                <div className="flex flex-wrap items-start gap-1.5" data-empty-properties="">
                    {chips}
                </div>
            )}
        </div>
    );
}

/** A group with no row left (every one of its properties is a chip) draws nothing. */
function Group(props: Parameters<typeof PropGroup>[0]) {
    return Children.toArray(props.children).length === 0 ? null : <PropGroup {...props} />;
}

/** The tags as chips; a press opens the tag picker. Tags the store sets from the state stay as they are. */
function TagField({
    data,
    onSave,
    chip = false,
}: {
    data: ShowResult;
    onSave: (tags: string[]) => void;
    chip?: boolean;
}) {
    const item = data.item;
    const derived = item.tags.filter((tag) => isDerivedTag(tag));
    const own = item.tags.filter((tag) => !isDerivedTag(tag));

    return (
        <PickerField
            label="Tags"
            width="w-80"
            chip={chip ? "Tags" : undefined}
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
        lead: <LabelIcon kind="project" value={name} />,
    }));

    return (
        <div className="flex min-w-0 flex-col gap-1">
            <LabelField kind="project" value={item.project}>
                <Combobox
                    label="Project; pick another to move it there"
                    trigger="quiet"
                    className={COMBO_CELL}
                    value={item.project}
                    options={options}
                    renderValue={() => <LabelChip kind="project" value={item.project} />}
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
            </LabelField>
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
                            reason={move.isPending ? "Moving…" : undefined}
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
            <InlineError error={move.error} onRetry={retryOf(move)} typed={false} />
        </div>
    );
}

/**
 * The parent's link fills its cell, and a long title wraps instead of being cut. Where a mouse points, the two buttons
 * lie over the cell's end, so the last 5 rem of the title fade out while they show; a touch screen keeps them beside
 * the title.
 */
const PARENT_LINK =
    "min-w-0 flex-1 text-start [overflow-wrap:anywhere] hover:underline pointer-fine:group-focus-within:[mask-image:linear-gradient(to_left,transparent_3.5rem,black_5rem)] pointer-fine:group-hover:[mask-image:linear-gradient(to_left,transparent_3.5rem,black_5rem)]";

/**
 * The parent: a link that opens it, with Change and Remove at the end of the cell on hover and keyboard focus; with no
 * parent, the cell itself opens the picker. Every state keeps the row as tall as the others.
 */
function ParentField({
    data,
    save,
    onOpenItem,
    chip = false,
}: {
    data: ShowResult;
    save: (patch: EditPatch) => Promise<unknown>;
    onOpenItem: (ref: string) => void;
    chip?: boolean;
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
                    <button
                        type="button"
                        className={chip ? CHIP : VALUE_CELL}
                        aria-label="Parent: none. Choose the parent"
                    >
                        {chip ? (
                            <ChipWords name="Parent" />
                        ) : (
                            <>
                                <span className="min-w-0 flex-1 text-muted-foreground">No parent</span>
                                <ChevronDown className={AFFORDANCE} aria-hidden="true" />
                            </>
                        )}
                    </button>
                )
            ) : (
                <div className="group relative flex min-w-0 items-center gap-1">
                    <ItemLink itemRef={parent} onOpen={onOpenItem} className={PARENT_LINK} data-peek-ref={parent}>
                        {/* The parent's name first, its ref quiet after it (principle 14). */}
                        {parentRow?.title}
                        <span className="sr-only">, </span>
                        <span className={parentRow === undefined ? "work-ref" : "work-ref ms-2"}>{parent}</span>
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
            <InlineError
                typed={false}
                error={error}
                onRetry={() => {
                    setError(null);
                    save({ parent: null }).catch((failure: unknown) => setError(failure));
                }}
            />
            {below.isError && <InlineError error={below.error} verb="read" onRetry={() => void below.refetch()} />}
        </div>
    );
}
