/**
 * The one create dialog (M1-1, M1-2, M1-3). Every entry point calls `openCreate`: the top bar's New button, the
 * command menu, the c and Shift C keys, a board column's +, an empty view, the detail. The title field takes quick-add
 * tokens with a live preview; the fields follow the type and the project's field rules; a dry run of `add` checks
 * the item as it is typed, so the button never promises what the store will refuse.
 */
import { DateField, ItemPickerPopover, TagPicker } from "@app/work/ui/components/pickers";
import { usePeople } from "@app/work/ui/components/pickers/data";
import { isManyLines, openPower, SimilarItems, TemplateMenu } from "@app/work/ui/features/power";
import { callWork, WorkCallError } from "@app/work/ui/lib/api";
import type { CreatePrefill } from "@app/work/ui/lib/create";
import { dayKey, formatDate } from "@app/work/ui/lib/dates";
import { useItem, useStateVerb, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { parseWorkSearch, patchWorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { UNDO_NOTE_MS, workUndo } from "@app/work/ui/lib/undo";
import { severityFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Diagnostic } from "@genesiscz/utils/output/reply";
import { ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { Select } from "@ui/arc/select/select";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { ChevronDown, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
    addParams,
    type CreateDraft,
    initialDraft,
    isItemType,
    isSeverity,
    LAST_USED_KEY,
    looksLikeRef,
    mergeQuick,
    parseLastUsed,
    previewWords,
    rememberCreate,
    SPOTTED_LABEL,
    type SpottedField,
    shapeOf,
    softWarnings,
} from "./draft";
import { parseQuickAdd, type QuickToken, withoutToken } from "./quick-add";

const DRY_RUN_DELAY_MS = 350;
/** The id of the undo stack's note (lib/undo.ts), so the create note replaces it instead of stacking. */
const UNDO_NOTE_ID = "work-undo";
const NO_SEVERITY = "none";
/** The fields that show their own diagnostics under them; any other diagnostic shows at the foot of the form. */
const SHOWN_FIELDS: ReadonlySet<string> = new Set([
    "title",
    "parent",
    "start",
    "due",
    "estimate",
    "where",
    "why",
    "userSees",
    "cost",
    "measured",
]);

const TOKEN_LABEL: Record<QuickToken["kind"], string> = {
    tag: "Tag",
    severity: "Severity",
    due: "Due",
    for: "For",
    parent: "Parent",
    estimate: "Estimate",
    type: "Type",
};

function readLast() {
    try {
        return parseLastUsed(localStorage.getItem(LAST_USED_KEY));
    } catch (error) {
        console.debug("[work] no last create choices", error);
        return parseLastUsed(null);
    }
}

function writeLast(value: ReturnType<typeof parseLastUsed>): void {
    try {
        localStorage.setItem(LAST_USED_KEY, SafeJSON.stringify(value));
    } catch (error) {
        console.debug("[work] the last create choices were not kept", error);
    }
}

function recordOf(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/** The ref of the first item of an add reply. */
function createdRef(data: unknown): string | undefined {
    const items = recordOf(data).items;
    const first = Array.isArray(items) ? recordOf(items[0]) : {};
    return typeof first.id === "string" ? first.id : undefined;
}

/** The ref of the first row of a list reply. */
function firstRef(data: unknown): string | undefined {
    const first = Array.isArray(data) ? recordOf(data[0]) : {};
    return typeof first.ref === "string" ? first.ref : undefined;
}

interface FieldRule {
    field: string;
    level: string;
    measure?: string;
}

/** The recommended and required fields of the type, from the project's rules (`config`). */
function rulesOf(data: unknown): FieldRule[] {
    const rows = recordOf(data).rows;
    const fields = Array.isArray(rows) ? recordOf(rows[0]).fields : undefined;

    if (!Array.isArray(fields)) {
        return [];
    }

    return fields.flatMap((entry): FieldRule[] => {
        const row = recordOf(entry);
        const value = recordOf(recordOf(row.resolved).value);
        const level = typeof value.level === "string" ? value.level : undefined;

        if (typeof row.field !== "string" || level === undefined || level === "off") {
            return [];
        }

        return [{ field: row.field, level, measure: typeof value.measure === "string" ? value.measure : undefined }];
    });
}

interface Check {
    pending: boolean;
    diagnostics: Diagnostic[];
    ok: boolean;
}

/** A dry run of the add on every pause in typing: the store's own refusals and warnings, per field (M1-9). */
function useDryRun(project: string, params: Record<string, unknown>, enabled: boolean): Check {
    const key = SafeJSON.stringify(params);
    const [check, setCheck] = useState<Check>({ pending: false, diagnostics: [], ok: true });

    useEffect(() => {
        if (!enabled || project === "") {
            setCheck({ pending: false, diagnostics: [], ok: true });
            return;
        }

        let live = true;
        setCheck((old) => ({ ...old, pending: true }));
        const timer = setTimeout(() => {
            const sent: Record<string, unknown> = SafeJSON.parse(key) ?? {};
            callWork("add", { title: "", type: "task", ...sent }, { dryRun: true, project })
                .then((reply) => {
                    if (live) {
                        setCheck({ pending: false, diagnostics: reply.diagnostics, ok: reply.ok });
                    }
                })
                .catch((error: unknown) => {
                    if (live) {
                        const diagnostics =
                            error instanceof WorkCallError
                                ? error.diagnostics
                                : [{ code: "unreachable", severity: "error" as const, message: String(error) }];
                        setCheck({ pending: false, diagnostics, ok: false });
                    }
                });
        }, DRY_RUN_DELAY_MS);

        return () => {
            live = false;
            clearTimeout(timer);
        };
    }, [key, project, enabled]);

    return check;
}

function FieldNote({ diagnostics }: { diagnostics: Diagnostic[] }) {
    if (diagnostics.length === 0) {
        return null;
    }

    return (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
            {diagnostics.map((diagnostic) => (
                <li
                    key={`${diagnostic.code}-${diagnostic.message}`}
                    className={toneClass(diagnostic.severity === "error" ? "danger" : "warn")}
                >
                    {diagnostic.message}
                </li>
            ))}
        </ul>
    );
}

function SmallLabel({ children, htmlFor }: { children: string; htmlFor?: string }) {
    return (
        <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
            {children}
        </label>
    );
}

export interface CreateDialogProps {
    prefill: CreatePrefill;
    /** The project of the page that opened it; used when the request names none. */
    project?: string;
    onClose: () => void;
}

export function CreateDialog({ prefill, project: pageProject, onClose }: CreateDialogProps) {
    const [draft, setDraft] = useState<CreateDraft>(() => initialDraft(prefill, readLast(), pageProject));
    const [another, setAnother] = useState(false);
    const [more, setMore] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Diagnostic[]>([]);
    const [template, setTemplate] = useState<string>();
    const titleRef = useRef<HTMLInputElement>(null);
    const projectRef = useRef<HTMLInputElement>(null);
    const ids = useId();
    const navigate = useNavigate();
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const projects = useQuery(workQuery("projects", {}));
    const { settings } = useWorkSettings();
    const people = usePeople(draft.project === "" ? undefined : draft.project);
    const add = useWorkWrite("add");
    const claim = useStateVerb("claim", draft.project);
    const move = useWorkWrite("move");

    const set = (patch: Partial<CreateDraft>): void => setDraft((old) => ({ ...old, ...patch }));
    const quick = useMemo(() => parseQuickAdd(draft.text), [draft.text]);
    const merged = useMemo(() => mergeQuick(draft, quick), [draft, quick]);

    // The parent: a >token wins over the picked parent; a token that is not a ref is the start of a title.
    const parentQuery = quick.parent;
    const parentSearch = useQuery({
        ...workQuery("list", { project: draft.project, q: parentQuery ?? "", limit: 1 }, { project: draft.project }),
        enabled: parentQuery !== undefined && !looksLikeRef(parentQuery) && draft.project !== "",
    });
    const parentRef =
        parentQuery === undefined
            ? draft.parent
            : looksLikeRef(parentQuery)
              ? parentQuery
              : firstRef(parentSearch.data);
    const parentItem = useItem(parentRef);
    const parentMissing = parentQuery !== undefined && parentRef === undefined && !parentSearch.isPending;

    const config = useQuery({
        ...workQuery("config", { project: draft.project, type: [merged.type] }, { project: draft.project }),
        enabled: draft.project !== "",
        staleTime: 60_000,
    });
    const rules = useMemo(() => rulesOf(config.data), [config.data]);
    const ruleOf = (field: string): FieldRule | undefined => rules.find((rule) => rule.field === field);
    const shape = shapeOf(
        merged.type,
        rules.filter((rule) => rule.level === "required").map((rule) => rule.field)
    );

    const params = addParams(draft, merged, parentRef);
    const titled = merged.title.trim() !== "";
    const check = useDryRun(draft.project, params, titled);
    const soft = softWarnings({
        merged,
        parentType: parentItem.data?.item.type,
        siblings: (parentItem.data?.children ?? [])
            .filter((child) => child.state !== "done" && child.state !== "dropped")
            .map((child) => child.title),
        today: dayKey(new Date()),
    });
    const all = [...check.diagnostics, ...soft, ...failure];
    const onField = (field: string): Diagnostic[] => all.filter((diagnostic) => diagnostic.field === field);
    const general = all.filter((diagnostic) => diagnostic.field === undefined || !SHOWN_FIELDS.has(diagnostic.field));
    // A ">title" parent that is still being looked up blocks too: without it the item would land at the top level.
    const parentUnresolved = parentQuery !== undefined && parentRef === undefined;
    const blocked = !titled || draft.project === "" || !check.ok || busy || parentUnresolved;

    // The title takes the focus when the place is known; on a page with no project the project field does.
    const startProject = useRef(draft.project);
    useEffect(() => {
        const timer = setTimeout(() => (startProject.current === "" ? projectRef : titleRef).current?.focus(), 0);
        return () => clearTimeout(timer);
    }, []);

    const typeOptions = ITEM_TYPES.map((type) => ({ value: type, label: typeFace(type).label }));
    const severityOptions = [
        { value: NO_SEVERITY, label: "Not judged" },
        ...SEVERITIES.map((severity) => ({ value: severity, label: severityFace(severity)?.label ?? severity })),
    ];
    const projectNames = projects.data ?? [];

    // The same placement as an open from the command menu: beside the view, or its own page.
    const openItem = (ref: string, project: string): void => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        const here = /^\/p\/[^/]+\/?$/.test(pathname) && pathname.startsWith(`/p/${encodeURIComponent(project)}`);
        void navigate({
            to: "/p/$project",
            params: { project },
            search: (prev) => patchWorkSearch(here ? parseWorkSearch(prev) : {}, { item: ref }),
        });
    };

    async function create(keepOpen: boolean): Promise<void> {
        if (blocked) {
            return;
        }

        setBusy(true);
        setFailure([]);
        const project = draft.project;
        const title = merged.title;

        try {
            const reply = await add.mutateAsync({ params: { title, type: merged.type, ...params }, call: { project } });
            const ref = createdRef(reply.data);

            // The item exists from here on. A later step that fails is reported and the draft still closes, so a second
            // press cannot add the same item again.
            const notDone: string[] = [];
            const after = async (words: string, step: () => Promise<unknown>): Promise<void> => {
                try {
                    await step();
                } catch (error) {
                    console.debug(`[work] created, but ${words}`, error);
                    notDone.push(`${words}: ${error instanceof Error ? error.message : String(error)}`);
                }
            };
            const place = draft.after;

            if (ref !== undefined && place !== undefined) {
                await after("not moved to its place", () =>
                    move.mutateAsync({ params: { ref, after: place }, call: { project }, undo: false })
                );
            }

            if (ref !== undefined && draft.state === "active") {
                await after("not claimed", () => claim.mutateAsync({ params: { ref }, undo: false }));
            }

            writeLast(rememberCreate(readLast(), { ...draft, type: merged.type, tags: merged.tags }, parentRef));
            // One note, not two: it takes the place of the undo stack's note and offers both Open and Undo.
            toast.success(`Created "${title}"`, {
                id: UNDO_NOTE_ID,
                duration: UNDO_NOTE_MS,
                action: ref === undefined ? undefined : { label: "Open", onClick: () => openItem(ref, project) },
                cancel: ref === undefined ? undefined : { label: "Undo", onClick: () => void workUndo.undo() },
            });

            if (notDone.length > 0) {
                toast.warning(`"${title}" was created, but ${notDone.join("; ")}`);
            }

            if (keepOpen) {
                // The place and the kind stay; the words go, so the next item starts from the same spot.
                set({ text: "", body: "", acceptance: "", where: "", why: "", userSees: "", cost: "", measured: "" });
                titleRef.current?.focus();
            } else {
                onClose();
            }
        } catch (error) {
            setFailure(
                error instanceof WorkCallError
                    ? error.diagnostics
                    : [{ code: "failed", severity: "error", message: String(error) }]
            );
        } finally {
            setBusy(false);
        }
    }

    const submit = (event: FormEvent): void => {
        event.preventDefault();
        void create(another);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void create(event.shiftKey || another);
        }
    };

    const typeFaceNow = typeFace(merged.type);
    const severityLabel = merged.severity === undefined ? undefined : severityFace(merged.severity)?.label;
    const preview = previewWords(merged, {
        type: typeFaceNow.label,
        severity: severityLabel,
        due: merged.due === undefined ? undefined : formatDate(merged.due, "day"),
    });
    const TypeIcon = typeFaceNow.icon;

    const spottedField = (field: SpottedField, multiline: boolean) => {
        const rule = ruleOf(field);
        const value = draft[field];
        const description =
            rule === undefined
                ? undefined
                : `${rule.level === "required" ? "Required" : "Recommended"}: ${rule.measure ?? ""}`.trim();
        const error = onField(field).find((diagnostic) => diagnostic.severity === "error")?.message;
        const props = {
            label: SPOTTED_LABEL[field],
            value,
            description,
            error,
            disabled: busy,
        };

        return multiline ? (
            <Textarea key={field} rows={2} {...props} onChange={(event) => set({ [field]: event.target.value })} />
        ) : (
            <Input key={field} {...props} onChange={(event) => set({ [field]: event.target.value })} />
        );
    };

    const planFields = (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-create-plan="">
            <div className="flex min-w-0 flex-col gap-1">
                <SmallLabel>Start</SmallLabel>
                <DateField value={draft.start} onChange={(value) => set({ start: value ?? undefined })} />
                <FieldNote diagnostics={onField("start")} />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
                <SmallLabel>Due</SmallLabel>
                <DateField value={merged.due} onChange={(value) => set({ due: value ?? undefined })} />
                <FieldNote diagnostics={onField("due")} />
            </div>
            <Input
                label="Estimate"
                placeholder="3, 90m, 2d"
                value={quick.estimate !== undefined ? String(quick.estimate) : draft.estimate}
                disabled={busy || quick.estimate !== undefined}
                error={onField("estimate").find((diagnostic) => diagnostic.severity === "error")?.message}
                onChange={(event) => set({ estimate: event.target.value })}
            />
        </div>
    );

    const seenFields = (
        <div className="flex flex-col gap-3" data-create-seen="">
            {spottedField("where", false)}
            {spottedField("why", true)}
            {spottedField("userSees", true)}
        </div>
    );

    const acceptanceField = (
        <Textarea
            label="Acceptance"
            description="What done means"
            rows={2}
            value={draft.acceptance}
            disabled={busy}
            onChange={(event) => set({ acceptance: event.target.value })}
        />
    );

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title="New item"
            description="Type a title; #tag !high ^fri @person ~3h /bug >parent fill the fields."
            data-e2e="work-create-dialog"
        >
            <form onSubmit={submit} onKeyDown={onKeyDown} className="flex min-h-0 flex-col" data-create-form="">
                <ModalBody>
                    <div className="flex flex-col gap-1.5">
                        <label htmlFor={`${ids}-title`} className="text-xs font-medium text-muted-foreground">
                            Title
                        </label>
                        <div className="flex items-center gap-2 rounded-md border border-input bg-background px-2.5 focus-within:ring-1 focus-within:ring-ring">
                            <TypeIcon
                                aria-hidden="true"
                                className={`size-4 flex-none ${toneClass(typeFaceNow.tone)}`}
                            />
                            <input
                                ref={titleRef}
                                id={`${ids}-title`}
                                value={draft.text}
                                autoComplete="off"
                                aria-describedby={`${ids}-preview`}
                                placeholder="Retry the webhook on 502 #billing !high ^fri"
                                className="h-10 min-w-0 flex-1 bg-transparent text-[0.9375rem] outline-none placeholder:text-muted-foreground/70"
                                disabled={busy}
                                onChange={(event) => set({ text: event.target.value })}
                                onPaste={(event) => {
                                    // A pasted list is many items: it goes to "Add many items" with this place (M1-14).
                                    const pasted = event.clipboardData.getData("text/plain");

                                    if (isManyLines(pasted)) {
                                        event.preventDefault();
                                        onClose();
                                        openPower({
                                            kind: "paste",
                                            project: draft.project === "" ? undefined : draft.project,
                                            parent: parentRef,
                                            text: pasted,
                                        });
                                    }
                                }}
                                onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing) {
                                        return;
                                    }

                                    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                                        event.preventDefault();
                                        void create(another || event.shiftKey);
                                    }
                                }}
                            />
                        </div>
                        {quick.tokens.length > 0 && (
                            <ul className="m-0 flex list-none flex-wrap gap-1 p-0" aria-label="Fields from the title">
                                {quick.tokens.map((token) => (
                                    <li key={token.token}>
                                        <span className="inline-flex h-6 items-center gap-1 rounded border border-border/70 bg-muted/40 ps-1.5 text-xs">
                                            <span className="text-muted-foreground">{TOKEN_LABEL[token.kind]}</span>
                                            <span className="max-w-40 truncate text-foreground">
                                                {token.kind === "parent" && parentItem.data !== undefined
                                                    ? parentItem.data.item.title
                                                    : token.kind === "due"
                                                      ? formatDate(token.value, "day")
                                                      : token.value}
                                            </span>
                                            <button
                                                type="button"
                                                aria-label={`Remove ${token.token}`}
                                                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                                                onClick={() => set({ text: withoutToken(draft.text, token.token) })}
                                            >
                                                <X aria-hidden="true" className="size-3" />
                                            </button>
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p id={`${ids}-preview`} className="m-0 text-xs text-muted-foreground" data-create-preview="">
                            {titled ? (
                                <>
                                    <span className="text-foreground">{merged.title}</span> · {preview}
                                    {parentItem.data !== undefined ? ` · under ${parentItem.data.item.title}` : ""}
                                </>
                            ) : (
                                "Enter creates. Cmd Enter with Shift keeps the dialog open for the next one."
                            )}
                        </p>
                        {parentMissing && (
                            <p className={`m-0 text-xs ${toneClass("warn")}`}>No item matches "{parentQuery}".</p>
                        )}
                        <FieldNote diagnostics={onField("title")} />
                        <SimilarItems project={draft.project} title={merged.title} />
                    </div>

                    <TemplateMenu
                        draft={draft}
                        value={template}
                        start={prefill.template}
                        onApply={(next, id) => {
                            setDraft(next);
                            setTemplate(id);
                        }}
                    />

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Input
                            ref={projectRef}
                            label="Project"
                            list={`${ids}-projects`}
                            value={draft.project}
                            placeholder="Pick or name a project"
                            description={
                                draft.project !== "" &&
                                projects.data !== undefined &&
                                !projectNames.includes(draft.project)
                                    ? "A new project starts with this item."
                                    : undefined
                            }
                            disabled={busy}
                            onChange={(event) =>
                                set({ project: event.target.value.trim(), parent: undefined, after: undefined })
                            }
                        />
                        <datalist id={`${ids}-projects`}>
                            {projectNames.map((name) => (
                                <option key={name} value={name} />
                            ))}
                        </datalist>
                        <Select
                            label="Type"
                            value={merged.type}
                            options={typeOptions}
                            disabled={quick.type !== undefined}
                            onValueChange={(value) => {
                                if (isItemType(value)) {
                                    set({ type: value });
                                }
                            }}
                        />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Select
                            label="Severity"
                            value={merged.severity ?? NO_SEVERITY}
                            options={severityOptions}
                            disabled={quick.severity !== undefined}
                            onValueChange={(value) => set({ severity: isSeverity(value) ? value : undefined })}
                        />
                        <Input
                            label="For"
                            list={`${ids}-people`}
                            value={merged.for ?? ""}
                            placeholder="Nobody"
                            disabled={busy || quick.for !== undefined}
                            onChange={(event) =>
                                set({ for: event.target.value.trim() === "" ? undefined : event.target.value })
                            }
                        />
                        <datalist id={`${ids}-people`}>
                            {(people.data ?? []).map((name) => (
                                <option key={name} value={name} />
                            ))}
                        </datalist>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                            <SmallLabel>Parent</SmallLabel>
                            {draft.parent !== undefined && parentQuery === undefined && (
                                <button
                                    type="button"
                                    className="work-link h-6 px-1 text-xs"
                                    onClick={() => set({ parent: undefined, after: undefined })}
                                >
                                    Top level
                                </button>
                            )}
                        </div>
                        <ParentField
                            project={draft.project}
                            value={parentRef}
                            title={parentItem.data?.item.title}
                            locked={parentQuery !== undefined}
                            onPick={(ref) => set({ parent: ref })}
                        />
                        <FieldNote diagnostics={onField("parent")} />
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <SmallLabel>Tags</SmallLabel>
                        <TagPicker
                            project={draft.project === "" ? undefined : draft.project}
                            value={merged.tags}
                            onChange={(tags) => {
                                // A tag removed in the picker that came from a #token leaves the title too.
                                const kept = (tag: string) =>
                                    tags.some((next) => next.toLowerCase() === tag.toLowerCase());
                                const text = quick.tokens
                                    .filter((token) => token.kind === "tag" && !kept(token.value))
                                    .reduce((line, token) => withoutToken(line, token.token), draft.text);
                                set({ tags: tags.filter((tag) => !quick.tags.includes(tag)), text });
                            }}
                        />
                    </div>

                    {shape.plan && planFields}
                    {shape.seen && seenFields}
                    {shape.acceptance && acceptanceField}

                    <Textarea
                        label="Text"
                        rows={3}
                        value={draft.body}
                        disabled={busy}
                        onChange={(event) => set({ body: event.target.value })}
                    />

                    <button
                        type="button"
                        className="work-link inline-flex h-7 items-center gap-1 self-start px-1 text-xs"
                        aria-expanded={more}
                        onClick={() => setMore((open) => !open)}
                    >
                        <ChevronDown
                            aria-hidden="true"
                            className={`size-3.5 transition-transform ${more ? "rotate-180" : ""}`}
                        />
                        {more ? "Fewer fields" : "More fields"}
                    </button>
                    {more && (
                        <div className="flex flex-col gap-3" data-create-more="">
                            {!shape.plan && planFields}
                            {!shape.seen && seenFields}
                            {!shape.acceptance && acceptanceField}
                            {spottedField("cost", false)}
                            {spottedField("measured", false)}
                            <Checkbox
                                label="A live user can hit it"
                                checked={draft.production}
                                onCheckedChange={(checked) => set({ production: checked === true })}
                            />
                        </div>
                    )}

                    <FieldNote diagnostics={general} />
                </ModalBody>
                <ModalFooter
                    hint={
                        <Checkbox
                            label="Create another"
                            checked={another}
                            onCheckedChange={(checked) => setAnother(checked === true)}
                        />
                    }
                >
                    <Button variant="ghost" onClick={onClose} disabled={busy}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" disabled={blocked} shortcut="⌘↵">
                        {busy ? "Creating…" : draft.state === "active" ? "Create and claim" : "Create"}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}

/** The parent as a button that opens the item picker; a >token in the title locks it. */
function ParentField({
    project,
    value,
    title,
    locked,
    onPick,
}: {
    project: string;
    value: string | undefined;
    title: string | undefined;
    locked: boolean;
    onPick: (ref: string) => void;
}) {
    return (
        <ItemPickerPopover
            label="Pick a parent"
            project={project === "" ? undefined : project}
            ready
            trigger={
                <button
                    type="button"
                    disabled={locked}
                    className="flex h-8 w-full items-center gap-2 rounded-md border border-input bg-background px-2.5 text-start text-sm disabled:opacity-60"
                >
                    {value === undefined ? (
                        <span className="text-muted-foreground">Top level</span>
                    ) : (
                        <>
                            <span className="work-ref flex-none">{value}</span>
                            <span className="min-w-0 truncate">{title ?? ""}</span>
                        </>
                    )}
                    <ChevronDown aria-hidden="true" className="ms-auto size-3.5 flex-none text-muted-foreground" />
                </button>
            }
            onPick={async (ref) => onPick(ref)}
        />
    );
}
