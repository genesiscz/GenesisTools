/**
 * The one create dialog (M1-1, M1-2, M1-3). Every entry point calls `openCreate`: the top bar's New button, the
 * command menu, the c and Shift C keys, a board column's +, an empty view, the detail. The title field takes quick-add
 * tokens with a live preview; the fields follow the type and the project's field rules; a dry run of `add` checks
 * the item as it is typed, so the button never promises what the store will refuse.
 */

import { DraftLine } from "@app/work/ui/components/DraftLine";
import { failureWords } from "@app/work/ui/components/Failure";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import {
    DateField,
    FieldTrigger,
    ItemPickerPopover,
    PersonPicker,
    PickField,
    TagPicker,
} from "@app/work/ui/components/pickers";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { isManyLines, openPower, SimilarItems, TemplateMenu } from "@app/work/ui/features/power";
import { type FieldRule, recordOf, rulesOf } from "@app/work/ui/features/power/replies";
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
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { ChevronDown, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
    addParams,
    type CreateDraft,
    hasTypedWords,
    initialDraft,
    isItemType,
    isSeverity,
    KEPT_CREATE_KEY,
    type KeptCreate,
    LAST_USED_KEY,
    looksLikeRef,
    mergeQuick,
    parseKeptCreate,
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
/** The code of a check that never reached the server: the button says so instead of "the store refuses it". */
const UNREACHABLE = "unreachable";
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

/** The dialog closed with typed words in it, in this tab (W-02); null when none waits. */
function readKept(base: CreateDraft): KeptCreate | null {
    try {
        return parseKeptCreate(sessionStorage.getItem(KEPT_CREATE_KEY), base);
    } catch (error) {
        console.debug("[work] no kept new item", error);
        return null;
    }
}

/** Keeps the typed draft for the next New, or forgets it (null): after Create, on Cancel, or with no words left. */
function writeKept(draft: CreateDraft | null): void {
    try {
        if (draft === null) {
            sessionStorage.removeItem(KEPT_CREATE_KEY);
        } else {
            sessionStorage.setItem(KEPT_CREATE_KEY, SafeJSON.stringify({ v: 1, ts: new Date().toISOString(), draft }));
        }
    } catch (error) {
        console.debug("[work] the new item was not kept", error);
    }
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
                                : [
                                      {
                                          code: UNREACHABLE,
                                          severity: "error" as const,
                                          message: error instanceof Error ? error.message : String(error),
                                      },
                                  ];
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
    // The words typed before an Escape or a click outside come back, with a line that says so (W-02).
    const [kept] = useState(() => readKept(initialDraft(prefill, readLast(), pageProject)));
    const [restored, setRestored] = useState(kept);
    const [draft, setDraft] = useState<CreateDraft>(
        () => kept?.draft ?? initialDraft(prefill, readLast(), pageProject)
    );
    const [asking, setAsking] = useState(false);
    const [forOpen, setForOpen] = useState(false);
    const [another, setAnother] = useState(false);
    const [more, setMore] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Diagnostic[]>([]);
    const [template, setTemplate] = useState<string>();
    const titleRef = useRef<HTMLInputElement>(null);
    const projectRef = useRef<HTMLButtonElement>(null);
    // Create was pressed with no project: the Project field says so until one is picked.
    const [askProject, setAskProject] = useState(false);
    const ids = useId();
    const navigate = useNavigate();
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const projects = useQuery(workQuery("projects", {}));
    const { settings } = useWorkSettings();
    const add = useWorkWrite("add");
    const claim = useStateVerb("claim", draft.project);
    const move = useWorkWrite("move");

    const set = (patch: Partial<CreateDraft>): void => setDraft((old) => ({ ...old, ...patch }));

    // Typed words stay for the next New until Create or Cancel (W-02): Escape and a click outside keep them.
    useEffect(() => {
        writeKept(hasTypedWords(draft) ? draft : null);
    }, [draft]);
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
    // A required one of these two is shown with the seen fields; else it waits under "More fields".
    const openExtras = (["cost", "measured"] as const).filter((field) => ruleOf(field)?.level === "required");
    const foldedExtras = (["cost", "measured"] as const).filter((field) => ruleOf(field)?.level !== "required");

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
    // The words a person reads on the Create button while it cannot run.
    const blockReason = busy
        ? "Creating the item…"
        : !titled
          ? "Type a title first"
          : draft.project === ""
            ? undefined
            : parentMissing
              ? `No item matches “${parentQuery}”: pick a parent, or take “>${parentQuery}” out of the title`
              : parentUnresolved
                ? "Looking for the parent…"
                : !check.ok
                  ? check.pending
                      ? "Checking the item…"
                      : check.diagnostics.some((diagnostic) => diagnostic.code === UNREACHABLE)
                        ? "The dashboard server cannot be reached; the words stay here until it is back"
                        : "The store refuses the item as it is: the lines in red say why"
                  : undefined;
    /** Why a field is locked: a token of the title sets it. */
    const setByToken = (kind: QuickToken["kind"]): string | undefined => {
        const token = quick.tokens.find((entry) => entry.kind === kind)?.token;
        return token === undefined
            ? undefined
            : `Set by “${token}” in the title; take it out of the title to pick here.`;
    };

    /** Escape and a click outside: the typed words stay for the next New, or the dialog asks first (a setting). */
    const requestClose = (): void => {
        if (busy) {
            return;
        }

        if (settings.createClose === "ask" && hasTypedWords(draft)) {
            setAsking(true);
            return;
        }

        onClose();
    };

    /** Cancel: the person throws the typed item away. */
    const cancel = (): void => {
        writeKept(null);
        onClose();
    };

    // The title takes the focus on every page, so typed words land in it; a missing project is asked for at Create (X-02).
    useEffect(() => {
        const timer = setTimeout(() => titleRef.current?.focus(), 0);
        return () => clearTimeout(timer);
    }, []);

    const typeOptions = ITEM_TYPES.map((type) => ({
        value: type,
        label: typeFace(type).label,
        lead: <LabelIcon kind="type" value={type} />,
    }));
    const severityOptions = [
        { value: NO_SEVERITY, label: "Not judged" },
        ...SEVERITIES.map((severity) => ({
            value: severity,
            label: severityFace(severity)?.label ?? severity,
            lead: <LabelIcon kind="severity" value={severity} />,
        })),
    ];
    const projectNames = projects.data ?? [];
    const projectOptions = projectNames.map((name) => ({
        value: name,
        label: name,
        lead: <LabelIcon kind="project" value={name} />,
    }));

    // The same placement as an open from the command menu: beside the view, or its own page.
    const openItem = (ref: string, project: string): void => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        const here = pathname.replace(/\/$/, "") === `/p/${encodeURIComponent(project)}`;
        void navigate({
            to: "/p/$project",
            params: { project },
            search: (prev) => patchWorkSearch(here ? parseWorkSearch(prev) : {}, { item: ref }),
        });
    };

    async function create(keepOpen: boolean): Promise<void> {
        if (titled && draft.project === "" && !busy) {
            // The place is asked for here: the field says so and takes the focus, and the typed words stay (X-02).
            setAskProject(true);
            projectRef.current?.focus();
            return;
        }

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
            setRestored(null);

            if (keepOpen) {
                // The place and the kind stay; the words go, so the next item starts from the same spot.
                set({ text: "", body: "", acceptance: "", where: "", why: "", userSees: "", cost: "", measured: "" });
                titleRef.current?.focus();
            } else {
                writeKept(null);
                onClose();
            }
        } catch (error) {
            setFailure(
                error instanceof WorkCallError
                    ? error.diagnostics
                    : [{ code: "failed", severity: "error", message: failureWords(error) }]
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
                description={setByToken("estimate")}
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
            {openExtras.map((field) => spottedField(field, false))}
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
                if (!open) {
                    requestClose();
                }
            }}
            title="New item"
            description="Type a title; #tag !high ^fri @person ~3h /bug >parent fill the fields."
            data-e2e="work-create-dialog"
        >
            <form onSubmit={submit} onKeyDown={onKeyDown} className="flex min-h-0 flex-col" data-create-form="">
                <ModalBody>
                    {asking && (
                        <div
                            role="group"
                            aria-label="Close the new item?"
                            className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--work-hairline)] px-2 py-1.5 text-xs"
                            data-e2e="work-create-ask-close"
                        >
                            <span className="work-tone-warn">You typed a new item. Close the dialog?</span>
                            <Button size="sm" variant="secondary" onClick={onClose}>
                                Close and keep it for the next New
                            </Button>
                            <Button size="sm" variant="ghost" onClick={cancel}>
                                Throw it away
                            </Button>
                            <Button size="sm" variant="ghost" autoFocus onClick={() => setAsking(false)}>
                                Keep editing
                            </Button>
                        </div>
                    )}
                    {restored !== null && (
                        <DraftLine
                            words="Not created yet: your item from"
                            ts={restored.ts}
                            onDiscard={() => {
                                setRestored(null);
                                setTemplate(undefined);
                                setDraft(initialDraft(prefill, readLast(), pageProject));
                            }}
                            discardTitle="Throw the kept words away and start from where this dialog was opened"
                            e2e="work-create-draft"
                        />
                    )}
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
                            <p className={`m-0 flex flex-wrap items-baseline gap-x-2 text-xs ${toneClass("warn")}`}>
                                No item matches "{parentQuery}".
                                <button
                                    type="button"
                                    className="work-link px-0 py-0"
                                    onClick={() => set({ text: withoutToken(draft.text, `>${parentQuery}`) })}
                                >
                                    Take "&gt;{parentQuery}" out of the title
                                </button>
                            </p>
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

                    {/* items-start: a note under one field never stretches or drops the field beside it (X-06). */}
                    <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
                        <PickField
                            label="Project"
                            note={
                                askProject && draft.project === "" ? (
                                    <span className={toneClass("warn")} role="alert">
                                        Pick or name a project for the new item, then press Create again.
                                    </span>
                                ) : draft.project !== "" &&
                                  projects.data !== undefined &&
                                  !projectNames.includes(draft.project) ? (
                                    "A new project starts with this item."
                                ) : undefined
                            }
                        >
                            {(labelId) => (
                                <Combobox
                                    label="Project"
                                    value={draft.project}
                                    options={projectOptions}
                                    allowCustom
                                    customWords="New project:"
                                    searchPlaceholder="Find or name a project"
                                    onChange={(value) =>
                                        set({ project: value.trim(), parent: undefined, after: undefined })
                                    }
                                >
                                    <FieldTrigger ref={projectRef} aria-labelledby={labelId} disabled={busy}>
                                        {draft.project === "" ? (
                                            <span className="text-[var(--arc-text-muted)]">Pick or name a project</span>
                                        ) : (
                                            <LabelChip kind="project" value={draft.project} />
                                        )}
                                    </FieldTrigger>
                                </Combobox>
                            )}
                        </PickField>
                        <PickField label="Type" note={setByToken("type")}>
                            {(labelId) => (
                                <Combobox
                                    label="Type"
                                    value={merged.type}
                                    options={typeOptions}
                                    searchPlaceholder="Find a type"
                                    onChange={(value) => {
                                        if (isItemType(value)) {
                                            set({ type: value });
                                        }
                                    }}
                                >
                                    <FieldTrigger aria-labelledby={labelId} disabled={quick.type !== undefined}>
                                        <LabelChip kind="type" value={merged.type} />
                                    </FieldTrigger>
                                </Combobox>
                            )}
                        </PickField>
                    </div>

                    <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
                        <PickField label="Severity" note={setByToken("severity")}>
                            {(labelId) => (
                                <Combobox
                                    label="Severity"
                                    value={merged.severity ?? NO_SEVERITY}
                                    options={severityOptions}
                                    searchPlaceholder="Find a severity"
                                    onChange={(value) => set({ severity: isSeverity(value) ? value : undefined })}
                                >
                                    <FieldTrigger aria-labelledby={labelId} disabled={quick.severity !== undefined}>
                                        {merged.severity === undefined ? (
                                            <span className="text-[var(--arc-text-muted)]">Not judged</span>
                                        ) : (
                                            <LabelChip kind="severity" value={merged.severity} />
                                        )}
                                    </FieldTrigger>
                                </Combobox>
                            )}
                        </PickField>
                        <PickField label="For" note={setByToken("for")}>
                            {(labelId) => (
                                <Popover open={forOpen} onOpenChange={setForOpen}>
                                    <PopoverTrigger asChild>
                                        <FieldTrigger
                                            aria-labelledby={labelId}
                                            aria-expanded={forOpen}
                                            disabled={busy || quick.for !== undefined}
                                        >
                                            {merged.for === undefined ? (
                                                <span className="text-[var(--arc-text-muted)]">Nobody</span>
                                            ) : (
                                                <WorkerName who={merged.for} />
                                            )}
                                        </FieldTrigger>
                                    </PopoverTrigger>
                                    <PopoverContent
                                        align="start"
                                        className="flex w-80 flex-col p-2"
                                        aria-label="For whom"
                                    >
                                        {forOpen && (
                                            <PersonPicker
                                                project={draft.project === "" ? undefined : draft.project}
                                                value={merged.for}
                                                onChange={(next) => {
                                                    set({ for: next ?? undefined });
                                                    setForOpen(false);
                                                }}
                                            />
                                        )}
                                    </PopoverContent>
                                </Popover>
                            )}
                        </PickField>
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
                        {parentQuery !== undefined && (
                            <span className="text-[length:var(--arc-text-xs)] text-[var(--arc-text-muted)]">
                                {setByToken("parent")}
                            </span>
                        )}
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
                            {foldedExtras.map((field) => spottedField(field, false))}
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
                    <Button
                        variant="ghost"
                        onClick={cancel}
                        reason={busy ? "Creating the item…" : undefined}
                        title={
                            settings.createClose === "ask"
                                ? "Close and throw the typed item away. Escape asks first."
                                : "Close and throw the typed item away. Escape closes and keeps the words for the next New."
                        }
                    >
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" reason={blockReason} shortcut="⌘↵">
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
                <FieldTrigger disabled={locked} aria-label="Parent">
                    {value === undefined ? (
                        <span className="text-[var(--arc-text-muted)]">Top level</span>
                    ) : (
                        <>
                            <span className="min-w-0 truncate">{title ?? ""}</span>
                            <span className="work-ref flex-none">{value}</span>
                        </>
                    )}
                </FieldTrigger>
            }
            onPick={async (ref) => onPick(ref)}
        />
    );
}
