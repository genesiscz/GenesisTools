/** The properties of an item: its type, severity, owner, tags, parent, dates and the facts the store keeps. */
import type { WorkInput } from "@app/work/ui/lib/api";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { severityFace, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, isDerivedTag, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { Input } from "@ui/vitrinka/atoms/input";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { actorLabel, addTags, fieldRows } from "./model";
import { InlineError, InlineText, PropRow, When } from "./parts";

type EditPatch = Omit<WorkInput<"edit">, "ref">;

const TYPE_OPTIONS = ITEM_TYPES.filter((type) => type !== "handoff").map((type) => ({
    value: type,
    label: typeFace(type).label,
}));
const SEVERITY_OPTIONS = SEVERITIES.map((severity) => ({
    value: severity,
    label: severityFace(severity)?.label ?? severity,
}));

/** One edit of this item through the web door; a refusal throws the store's words to the control that asked. */
function useEdit(ref: string, project: string): (patch: EditPatch) => Promise<unknown> {
    const edit = useWorkWrite("edit");
    return (patch) => edit.mutateAsync({ params: { ref, ...patch }, call: { project } });
}

export function Properties({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const save = useEdit(item.id, item.project);
    const [pickError, setPickError] = useState<unknown>(null);
    const pick = (field: string, patch: EditPatch): void => {
        setPickError(null);
        save(patch).catch((error: unknown) => setPickError({ field, error }));
    };
    const pickFailure = (field: string): unknown =>
        typeof pickError === "object" &&
        pickError !== null &&
        "field" in pickError &&
        pickError.field === field &&
        "error" in pickError
            ? pickError.error
            : null;

    return (
        <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3" data-section="properties">
            <PropRow label="Type" field="type">
                {item.type === "handoff" ? (
                    <span title="A handoff stays a handoff; make a new item instead.">{typeFace(item.type).label}</span>
                ) : (
                    <Combobox
                        label="Type"
                        trigger="quiet"
                        value={item.type}
                        options={TYPE_OPTIONS}
                        onChange={(next) => pick("type", { type: ITEM_TYPES.find((type) => type === next) })}
                    />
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
                <InlineText
                    label="For"
                    value={item.for ?? ""}
                    placeholder="Nobody named"
                    onSave={(next) => save({ for: next })}
                />
            </PropRow>
            <PropRow label="Tags" field="tags">
                <TagEditor tags={item.tags} save={save} />
            </PropRow>
            <PropRow label="Parent" field="parent">
                <ParentField data={data} save={save} onOpenItem={onOpenItem} />
            </PropRow>
            <PropRow label="Start" field="start">
                <InlineText
                    label="Start"
                    type="date"
                    value={item.fields.start ?? ""}
                    placeholder="No start day"
                    onSave={(next) => save({ start: next.length > 0 ? next : null })}
                />
            </PropRow>
            <PropRow label="Due" field="due">
                <InlineText
                    label="Due"
                    type="date"
                    value={item.fields.due ?? ""}
                    placeholder="No due day"
                    onSave={(next) => save({ due: next.length > 0 ? next : null })}
                />
            </PropRow>
            <PropRow label="Estimate" field="estimate">
                <InlineText
                    label="Estimate in hours"
                    type="number"
                    value={item.fields.estimate === undefined ? "" : String(item.fields.estimate)}
                    display={`${item.fields.estimate} h`}
                    placeholder="Not estimated"
                    onSave={async (next) => {
                        if (next.length === 0) {
                            return save({ estimate: null });
                        }

                        const hours = Number(next);

                        if (!Number.isFinite(hours) || hours < 0) {
                            throw new Error("Write the hours as a number, 0 or more.");
                        }

                        return save({ estimate: hours });
                    }}
                />
            </PropRow>
            <PropRow label="Worker" field="worker">
                {item.worker === undefined ? (
                    <span className="text-muted-foreground">Nobody claimed it</span>
                ) : (
                    <span>
                        {actorLabel(item.worker)}
                        {item.worker.model !== null && (
                            <span className="text-muted-foreground"> · {item.worker.model}</span>
                        )}
                    </span>
                )}
            </PropRow>
            <PropRow label="Project" field="project">
                {item.project}
            </PropRow>
            <PropRow label="Ref" field="id">
                <span className="work-ref">{item.id}</span>
                <span className="text-muted-foreground"> · revision {item.rev}</span>
                {item.rank !== undefined && <span className="work-ref"> · rank {item.rank}</span>}
            </PropRow>
            <PropRow label="Created" field="createdTs">
                <When ts={item.createdTs} />
                <span className="text-muted-foreground"> by {actorLabel(item.createdBy)}</span>
                {item.createdBy.branch !== null && (
                    <span className="work-ref">
                        {" "}
                        · {item.createdBy.branch}
                        {item.createdBy.commitSha !== null ? ` @ ${item.createdBy.commitSha.slice(0, 10)}` : ""}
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
            {fieldRows(item.fields).map((row) => (
                <PropRow key={row.key} label={row.label} field={`fields.${row.key}`}>
                    <span className="whitespace-pre-wrap">{row.value}</span>
                </PropRow>
            ))}
        </dl>
    );
}

function TagEditor({ tags, save }: { tags: string[]; save: (patch: EditPatch) => Promise<unknown> }) {
    const [typed, setTyped] = useState("");
    const [error, setError] = useState<unknown>(null);
    const [busy, setBusy] = useState(false);

    const write = async (next: string[]): Promise<void> => {
        setBusy(true);
        setError(null);

        try {
            await save({ tags: next });
            setTyped("");
        } catch (failure) {
            setError(failure);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1">
                {tags.map((tag) => (
                    <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded border border-[var(--work-hairline)] px-1.5 text-xs"
                        data-tag={tag}
                        title={isDerivedTag(tag) ? "The store sets this tag from the state" : undefined}
                    >
                        {tag}
                        {!isDerivedTag(tag) && (
                            <button
                                type="button"
                                className="text-muted-foreground hover:text-foreground"
                                aria-label={`Remove the tag ${tag}`}
                                disabled={busy}
                                onClick={() => void write(tags.filter((entry) => entry !== tag))}
                            >
                                <X className="size-3" />
                            </button>
                        )}
                    </span>
                ))}
                <form
                    className="min-w-32 flex-1"
                    onSubmit={(event) => {
                        event.preventDefault();
                        const next = addTags(tags, typed);

                        if (next.length !== tags.length) {
                            void write(next);
                        }
                    }}
                >
                    <Input
                        size="sm"
                        variant="quiet"
                        value={typed}
                        disabled={busy}
                        aria-label="Add tags"
                        placeholder={tags.length === 0 ? "No tags. Type one and press Enter" : "Add a tag"}
                        onChange={(event) => setTyped(event.target.value)}
                    />
                </form>
            </div>
            <InlineError error={error} />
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
                    <button
                        type="button"
                        className="min-w-0 truncate text-start hover:underline"
                        onClick={() => onOpenItem(parent)}
                    >
                        <span className="work-ref me-1">{parent}</span>
                        {parentRow?.title}
                    </button>
                )}
                <ItemPicker
                    label="Choose the parent"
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
