/**
 * The one create panel (M1-1, M1-2, M1-3). Every entry point calls `openCreate`: the top bar's New button, the
 * command menu, the c and Shift C keys, a board column's +, an empty view, the detail. It holds the place as two chips,
 * the title, the text and one line of property chips, each opened by its key from `WORK_KEYS`. The title takes quick-add
 * tokens; the extra fields follow the type and the project's field rules; a dry run of `add` checks the item as it is
 * typed, so the button never promises what the store will refuse.
 */

import { DraftLine } from "@app/work/ui/components/DraftLine";
import { failureWords } from "@app/work/ui/components/Failure";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { DateField, ItemPickerPopover, PersonPicker, TagPicker } from "@app/work/ui/components/pickers";
import { useNumberPick } from "@app/work/ui/components/pickers/number-pick";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { isManyLines, openPower, SimilarItems, TemplateMenu } from "@app/work/ui/features/power";
import { type FieldRule, recordOf, rulesOf } from "@app/work/ui/features/power/replies";
import { callWork, WorkCallError } from "@app/work/ui/lib/api";
import type { CreatePrefill } from "@app/work/ui/lib/create";
import { dayKey, formatDate } from "@app/work/ui/lib/dates";
import { useItem, useStateVerb, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { isCharacterPress, keyHint, letterKeysOn, matchKeys, type WorkKeyId } from "@app/work/ui/lib/keys";
import { typesText } from "@app/work/ui/lib/layers";
import { parseWorkSearch, patchWorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { pushUndo, UNDO_NOTE_MS, type UndoEntry, workUndo } from "@app/work/ui/lib/undo";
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
import {
    CalendarDays,
    Check as CheckMark,
    ChevronDown,
    ChevronRight,
    ClipboardList,
    Flag,
    FolderTree,
    Tag,
    User,
    X,
} from "lucide-react";
import {
    type ButtonHTMLAttributes,
    type FormEvent,
    forwardRef,
    type KeyboardEvent,
    type ReactNode,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
} from "react";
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
    type MergedDraft,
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
import { parseEstimate, parseQuickAdd, type QuickToken, withoutToken } from "./quick-add";

const DRY_RUN_DELAY_MS = 350;
/** The reason the Undo of a new item drops it with: the store has no delete. */
export const UNDO_CREATE_WHY = "Undone right after create";
/** The new item's own note, apart from the undo stack's, so its card never stays under a later "Undone" note. */
const CREATED_NOTE_ID = "work-created";
/** How long the new row is looked for before the panel gives up selecting it. */
const REVEAL_TRIES = 30;
const REVEAL_PAUSE_MS = 100;

export type CreateChipId = "state" | "type" | "severity" | "tags" | "parent" | "for" | "due";

/** The key of each chip, by its id in the one key table. */
const CHIP_KEY: Record<CreateChipId, WorkKeyId> = {
    state: "set-state",
    type: "set-type",
    severity: "set-severity",
    tags: "set-tags",
    parent: "move",
    for: "assign",
    due: "set-due",
};

/** The chip a press opens ("s", "shift+d", "l"), else undefined. */
export function chipOfPress(press: string): CreateChipId | undefined {
    const id = matchKeys(undefined, press).spec?.id;

    for (const [chip, key] of Object.entries(CHIP_KEY)) {
        if (key === id && isChipId(chip)) {
            return chip;
        }
    }

    return undefined;
}

function isChipId(value: string): value is CreateChipId {
    return value in CHIP_KEY;
}

/** The draft of the next item with "Create more": the place and every chip stay, the words go. */
export function nextDraft(draft: CreateDraft, merged: MergedDraft, parent: string | undefined): CreateDraft {
    return {
        ...draft,
        type: merged.type,
        severity: merged.severity,
        tags: merged.tags,
        for: merged.for,
        due: merged.due,
        // The typed words ("2d") stay while they mean the same hours; a `~3h` of the title fills the field.
        estimate:
            merged.estimate === undefined || merged.estimate === parseEstimate(draft.estimate)
                ? draft.estimate
                : String(merged.estimate),
        parent,
        text: "",
        body: "",
        acceptance: "",
        where: "",
        why: "",
        userSees: "",
        cost: "",
        measured: "",
    };
}

/** True while a dialog is on screen. */
function dialogOnScreen(): boolean {
    return [...document.querySelectorAll('[role="dialog"]')].some(
        (element) => element.closest("[inert]") === null && element.getClientRects().length > 0
    );
}

/** A row that never came: the focus goes back to what opened the panel, else to the cursor row, not to the page. */
function focusOpener(opener: Element | null): void {
    const active = document.activeElement;

    if (dialogOnScreen() || (active !== null && active !== document.body)) {
        return;
    }

    const target =
        opener instanceof HTMLElement && opener.isConnected && opener !== document.body
            ? opener
            : document.querySelector<HTMLElement>(".work-main [data-focused] [data-task-id]");
    target?.focus({ preventScroll: true });
}

/** Selects the new row: once the panel is gone and the list has it, the row takes the focus. */
function revealRow(ref: string, opener: Element | null, tries = REVEAL_TRIES): void {
    const row = dialogOnScreen()
        ? null
        : document.querySelector<HTMLElement>(`.work-main [data-task-id="${CSS.escape(ref)}"]`);

    if (row !== null) {
        row.scrollIntoView({ block: "nearest" });
        row.focus({ preventScroll: true });
        return;
    }

    if (tries > 0) {
        setTimeout(() => revealRow(ref, opener, tries - 1), REVEAL_PAUSE_MS);
        return;
    }

    focusOpener(opener);
}

async function copyRef(ref: string): Promise<void> {
    try {
        await navigator.clipboard.writeText(ref);
        toast(`Copied ${ref}`);
    } catch (error) {
        console.debug("[work] the clipboard refused", error);
        toast.error(`The browser would not copy ${ref}.`);
    }
}

/** The note of a new item: its ref, its title, Open, Copy ref and Undo. */
function CreatedNote({
    refId,
    title,
    onOpen,
    onUndo,
}: {
    refId: string;
    title: string;
    onOpen: () => void;
    onUndo: () => void;
}) {
    const close = (): void => {
        toast.dismiss(CREATED_NOTE_ID);
    };

    return (
        <div
            className="flex w-[356px] flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md"
            data-e2e="work-created-note"
        >
            <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                    <p className="m-0 text-sm">
                        Created <span className="work-ref">{refId}</span>
                    </p>
                    <p className="m-0 truncate text-xs text-muted-foreground">{title}</p>
                </div>
                <button
                    type="button"
                    aria-label="Dismiss"
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                    onClick={close}
                >
                    <X aria-hidden="true" className="size-3.5" />
                </button>
            </div>
            <div className="flex gap-2">
                <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                        close();
                        onOpen();
                    }}
                >
                    Open
                </Button>
                <Button size="sm" variant="secondary" onClick={() => void copyRef(refId)}>
                    Copy ref
                </Button>
                <Button size="sm" variant="ghost" onClick={onUndo}>
                    Undo
                </Button>
            </div>
        </div>
    );
}

interface CreateChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    /** True when the property has no value: the chip is drawn dashed. */
    empty?: boolean;
    /** The chip's key, printed on it while single-letter keys are on. */
    hint?: string;
}

/** One property as a button: it opens the picker of that property. */
const CreateChip = forwardRef<HTMLButtonElement, CreateChipProps>(function CreateChip(
    { empty = false, hint, children, className = "", type = "button", ...props },
    ref
) {
    return (
        <button
            ref={ref}
            type={type}
            className={`inline-flex h-7 max-w-64 items-center gap-1.5 rounded-md border px-2 text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-expanded:bg-muted/60 ${
                empty ? "border-dashed border-border text-muted-foreground" : "border-border bg-muted/30"
            } ${className}`}
            {...props}
        >
            {children}
            {hint !== undefined && (
                <span aria-hidden="true" className="text-[0.6875rem] text-muted-foreground">
                    {hint}
                </span>
            )}
        </button>
    );
});

/** A chip with its picker in a popover; the picker gets the function that closes it. */
function ChipPopover({
    label,
    trigger,
    children,
}: {
    label: string;
    trigger: ReactNode;
    children: (close: () => void) => ReactNode;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            <PopoverContent align="start" className="flex w-80 flex-col gap-2 p-2" aria-label={label}>
                {open && children(() => setOpen(false))}
            </PopoverContent>
        </Popover>
    );
}

interface MenuOption {
    value: string;
    label: string;
    lead?: ReactNode;
}

/** A short list where 1 to 9 pick a row. */
function NumberedList({
    value,
    options,
    onPick,
}: {
    value: string;
    options: readonly MenuOption[];
    onPick: (value: string) => void;
}) {
    useNumberPick(options.length, (index) => {
        const option = options[index];

        if (option !== undefined) {
            onPick(option.value);
        }
    });

    return (
        <ul className="m-0 flex list-none flex-col p-0">
            {options.map((option, index) => (
                <li key={option.value}>
                    <button
                        type="button"
                        aria-pressed={option.value === value}
                        className="flex h-7 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-muted/60 focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
                        onClick={() => onPick(option.value)}
                    >
                        {option.lead}
                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                        {option.value === value && <CheckMark aria-hidden="true" className="size-3.5" />}
                        {index < 9 && (
                            <span className="w-3 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                        )}
                    </button>
                </li>
            ))}
        </ul>
    );
}
/** The code of a check that never reached the server: the button says so instead of "the store refuses it". */
const UNREACHABLE = "unreachable";
/** The id of the undo stack's note (lib/undo.ts), so the create note replaces it instead of stacking. */
const UNDO_NOTE_ID = "work-undo";
const NO_SEVERITY = "none";
const STATE_OPTIONS = [
    { value: "open", label: "Open" },
    { value: "active", label: "Active, claimed by you" },
];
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
    const [another, setAnother] = useState(false);
    const [more, setMore] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Diagnostic[]>([]);
    const [template, setTemplate] = useState<string>();
    const titleRef = useRef<HTMLInputElement>(null);
    const projectRef = useRef<HTMLButtonElement>(null);
    const formRef = useRef<HTMLFormElement>(null);
    const chips = useRef<Partial<Record<CreateChipId, HTMLButtonElement | null>>>({});
    // Set once the item is made and the panel closes: the focus then goes to the new row, not to the opener.
    const revealing = useRef(false);
    // What had the focus before the panel took it: where it goes when the new row never shows.
    const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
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
    const drop = useStateVerb("drop", draft.project);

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

    // Escape in a field with words leaves the field, as everywhere in the dashboard, so the chip keys work; the next
    // Escape closes. It runs before the dialog's own Escape.
    useEffect(() => {
        const onEscape = (event: globalThis.KeyboardEvent): void => {
            const target = event.target;

            if (event.key !== "Escape" || !(target instanceof Node) || !formRef.current?.contains(target)) {
                return;
            }

            if (
                (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
                typesText(target) &&
                target.value !== ""
            ) {
                event.preventDefault();
                formRef.current.focus({ preventScroll: true });
            }
        };

        window.addEventListener("keydown", onEscape, true);
        return () => window.removeEventListener("keydown", onEscape, true);
    }, []);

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
            const reply = await add.mutateAsync({
                params: { title, type: merged.type, ...params },
                call: { project },
                undo: false,
            });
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

            writeLast(rememberCreate(readLast(), { ...draft, type: merged.type }, parentRef));

            if (ref === undefined) {
                toast.success(`Created "${title}"`, { duration: UNDO_NOTE_MS });
            } else {
                const created: UndoEntry = {
                    label: `Created "${title}"`,
                    undo: async () => {
                        toast.dismiss(CREATED_NOTE_ID);
                        await drop.mutateAsync({
                            params: { refs: [ref], why: UNDO_CREATE_WHY },
                            call: { project },
                            undo: false,
                        });
                    },
                };
                pushUndo(created);
                // One note, not two: this card stands for the undo stack's plain note.
                toast.dismiss(UNDO_NOTE_ID);
                toast.custom(
                    () => (
                        <CreatedNote
                            refId={ref}
                            title={title}
                            onOpen={() => openItem(ref, project)}
                            // This item's own entry: a later write is on top of the stack by then.
                            onUndo={() => void workUndo.undo(created)}
                        />
                    ),
                    { id: CREATED_NOTE_ID, duration: UNDO_NOTE_MS }
                );
            }

            if (notDone.length > 0) {
                toast.warning(`"${title}" was created, but ${notDone.join("; ")}`);
            }
            setRestored(null);

            if (keepOpen) {
                setDraft(nextDraft(draft, merged, parentRef));
                titleRef.current?.focus();
            } else {
                writeKept(null);

                if (ref !== undefined) {
                    revealing.current = true;
                    revealRow(ref, opener);
                }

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
            return;
        }

        // A letter outside a text field is a chip's key. A popover of the panel is drawn outside the form: it keeps its
        // own letters.
        const target = event.target;

        if (event.metaKey || event.ctrlKey || event.altKey || !(target instanceof Node)) {
            return;
        }

        if (!event.currentTarget.contains(target) || typesText(target)) {
            return;
        }

        const lower = event.key.toLowerCase();
        const press = event.shiftKey && /^[a-z]$/.test(lower) ? `shift+${lower}` : lower;

        if (!isCharacterPress(press)) {
            return;
        }

        // The page behind the panel reads none of them.
        event.stopPropagation();
        const chip = letterKeysOn() ? chipOfPress(press) : undefined;

        if (chip !== undefined) {
            event.preventDefault();
            chips.current[chip]?.click();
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
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-create-plan="">
            <div className="flex min-w-0 flex-col gap-1">
                <SmallLabel>Start</SmallLabel>
                <DateField value={draft.start} onChange={(value) => set({ start: value ?? undefined })} />
                <FieldNote diagnostics={onField("start")} />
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

    const hint = (chip: CreateChipId): string | undefined => (letterKeysOn() ? keyHint(CHIP_KEY[chip]) : undefined);
    const chipRef = (chip: CreateChipId) => (element: HTMLButtonElement | null) => {
        chips.current[chip] = element;
    };
    const projectNote =
        askProject && draft.project === "" ? (
            <span className={toneClass("warn")} role="alert">
                Pick or name a project for the new item, then press Create again.
            </span>
        ) : draft.project !== "" && projects.data !== undefined && !projectNames.includes(draft.project) ? (
            "A new project starts with this item."
        ) : undefined;
    const active = draft.state === "active";
    // A project rule that demands acceptance keeps it open; else it waits behind its chip.
    const acceptanceRequired = ruleOf("acceptance")?.level === "required";

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open) {
                    requestClose();
                }
            }}
            onCloseAutoFocus={(event) => {
                if (revealing.current) {
                    event.preventDefault();
                }
            }}
            title="New item"
            srOnlyTitle
            description="Type a title; #tag !high ^fri @person ~3h /bug >parent fill the fields."
            data-e2e="work-create-dialog"
        >
            <form
                ref={formRef}
                tabIndex={-1}
                onSubmit={submit}
                onKeyDown={onKeyDown}
                className="flex min-h-0 flex-col outline-none"
                data-create-form=""
            >
                <div className="flex items-center gap-1.5 px-6 pt-1" data-create-place="">
                    <Combobox
                        label="Project"
                        value={draft.project}
                        options={projectOptions}
                        allowCustom
                        customWords="New project:"
                        searchPlaceholder="Find or name a project"
                        onChange={(value) => set({ project: value.trim(), parent: undefined, after: undefined })}
                    >
                        <CreateChip ref={projectRef} disabled={busy} empty={draft.project === ""} aria-label="Project">
                            {draft.project === "" ? (
                                "Pick a project"
                            ) : (
                                <LabelChip kind="project" value={draft.project} />
                            )}
                        </CreateChip>
                    </Combobox>
                    <ChevronRight aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />
                    <ParentChip
                        ref={chipRef("parent")}
                        project={draft.project}
                        value={parentRef}
                        title={parentItem.data?.item.title}
                        locked={parentQuery !== undefined}
                        lockedWhy={setByToken("parent")}
                        hint={hint("parent")}
                        onPick={(ref) => set({ parent: ref })}
                    />
                    {draft.parent !== undefined && parentQuery === undefined && (
                        <button
                            type="button"
                            aria-label="Move to the top level"
                            title="Move to the top level"
                            className="inline-flex size-6 flex-none items-center justify-center rounded text-muted-foreground hover:text-foreground"
                            onClick={() => set({ parent: undefined, after: undefined })}
                        >
                            <X aria-hidden="true" className="size-3" />
                        </button>
                    )}
                    <button
                        type="button"
                        aria-label="Close"
                        className="ms-auto inline-flex size-7 flex-none items-center justify-center rounded text-muted-foreground hover:text-foreground"
                        onClick={requestClose}
                    >
                        <X aria-hidden="true" className="size-4" />
                    </button>
                </div>
                <ModalBody>
                    {projectNote !== undefined && <p className="m-0 text-xs text-muted-foreground">{projectNote}</p>}
                    <FieldNote diagnostics={onField("parent")} />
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
                        <div className="flex items-center gap-2">
                            <TypeIcon
                                aria-hidden="true"
                                className={`size-4 flex-none ${toneClass(typeFaceNow.tone)}`}
                            />
                            <input
                                ref={titleRef}
                                id={`${ids}-title`}
                                value={draft.text}
                                autoComplete="off"
                                aria-label="Title"
                                aria-describedby={quick.tokens.length > 0 ? `${ids}-preview` : undefined}
                                placeholder="Retry the webhook on 502 #billing !high ^fri"
                                className="h-10 min-w-0 flex-1 bg-transparent text-xl font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground/70"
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
                        {quick.tokens.length > 0 && titled && (
                            <p
                                id={`${ids}-preview`}
                                className="m-0 text-xs text-muted-foreground"
                                data-create-preview=""
                            >
                                <span className="text-foreground">{merged.title}</span> · {preview}
                                {parentItem.data !== undefined ? ` · under ${parentItem.data.item.title}` : ""}
                            </p>
                        )}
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

                    <textarea
                        aria-label="Text"
                        rows={3}
                        value={draft.body}
                        disabled={busy}
                        placeholder="Add text, acceptance or a checklist…"
                        className="resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
                        onChange={(event) => set({ body: event.target.value })}
                    />

                    <div className="flex flex-wrap items-center gap-1.5" data-create-chips="">
                        <ChipPopover
                            label="State"
                            trigger={
                                <CreateChip ref={chipRef("state")} disabled={busy} hint={hint("state")}>
                                    {active ? "Active" : "Open"}
                                </CreateChip>
                            }
                        >
                            {(close) => (
                                <NumberedList
                                    value={active ? "active" : "open"}
                                    options={STATE_OPTIONS}
                                    onPick={(value) => {
                                        set({ state: value === "active" ? "active" : undefined });
                                        close();
                                    }}
                                />
                            )}
                        </ChipPopover>
                        <ChipPopover
                            label="Type"
                            trigger={
                                <CreateChip
                                    ref={chipRef("type")}
                                    aria-label="Type"
                                    disabled={busy || quick.type !== undefined}
                                    title={setByToken("type")}
                                    hint={hint("type")}
                                >
                                    <LabelChip kind="type" value={merged.type} />
                                </CreateChip>
                            }
                        >
                            {(close) => (
                                <NumberedList
                                    value={merged.type}
                                    options={typeOptions}
                                    onPick={(value) => {
                                        if (isItemType(value)) {
                                            set({ type: value });
                                        }

                                        close();
                                    }}
                                />
                            )}
                        </ChipPopover>
                        <ChipPopover
                            label="Severity"
                            trigger={
                                <CreateChip
                                    ref={chipRef("severity")}
                                    empty={merged.severity === undefined}
                                    disabled={busy || quick.severity !== undefined}
                                    title={setByToken("severity")}
                                    hint={hint("severity")}
                                >
                                    {merged.severity === undefined ? (
                                        <>
                                            <Flag aria-hidden="true" className="size-3.5" />
                                            Severity
                                        </>
                                    ) : (
                                        <LabelChip kind="severity" value={merged.severity} />
                                    )}
                                </CreateChip>
                            }
                        >
                            {(close) => (
                                <NumberedList
                                    value={merged.severity ?? NO_SEVERITY}
                                    options={severityOptions}
                                    onPick={(value) => {
                                        set({ severity: isSeverity(value) ? value : undefined });
                                        close();
                                    }}
                                />
                            )}
                        </ChipPopover>
                        <ChipPopover
                            label="Tags"
                            trigger={
                                <CreateChip
                                    ref={chipRef("tags")}
                                    empty={merged.tags.length === 0}
                                    disabled={busy}
                                    hint={hint("tags")}
                                >
                                    <Tag aria-hidden="true" className="size-3.5" />
                                    <span className="truncate">
                                        {merged.tags.length === 0 ? "Tags" : merged.tags.join(", ")}
                                    </span>
                                </CreateChip>
                            }
                        >
                            {() => (
                                <TagPicker
                                    autoFocus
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
                            )}
                        </ChipPopover>
                        <ChipPopover
                            label="For whom"
                            trigger={
                                <CreateChip
                                    ref={chipRef("for")}
                                    empty={merged.for === undefined}
                                    disabled={busy || quick.for !== undefined}
                                    title={setByToken("for")}
                                    hint={hint("for")}
                                >
                                    {merged.for === undefined ? (
                                        <>
                                            <User aria-hidden="true" className="size-3.5" />
                                            Worker
                                        </>
                                    ) : (
                                        <WorkerName who={merged.for} />
                                    )}
                                </CreateChip>
                            }
                        >
                            {(close) => (
                                <PersonPicker
                                    project={draft.project === "" ? undefined : draft.project}
                                    value={merged.for}
                                    onChange={(next) => {
                                        set({ for: next ?? undefined });
                                        close();
                                    }}
                                />
                            )}
                        </ChipPopover>
                        <ChipPopover
                            label="Due day"
                            trigger={
                                <CreateChip
                                    ref={chipRef("due")}
                                    empty={merged.due === undefined}
                                    disabled={busy || quick.due !== undefined}
                                    title={setByToken("due")}
                                    hint={hint("due")}
                                >
                                    <CalendarDays aria-hidden="true" className="size-3.5" />
                                    {merged.due === undefined ? "Due day" : formatDate(merged.due, "day")}
                                </CreateChip>
                            }
                        >
                            {() => (
                                <DateField value={merged.due} onChange={(value) => set({ due: value ?? undefined })} />
                            )}
                        </ChipPopover>
                        {!acceptanceRequired && (
                            <ChipPopover
                                label="Acceptance"
                                trigger={
                                    <CreateChip empty={draft.acceptance.trim() === ""} disabled={busy}>
                                        <ClipboardList aria-hidden="true" className="size-3.5" />
                                        {draft.acceptance.trim() === "" ? "Acceptance" : "Acceptance set"}
                                    </CreateChip>
                                }
                            >
                                {() => <div className="flex flex-col">{acceptanceField}</div>}
                            </ChipPopover>
                        )}
                    </div>
                    <FieldNote diagnostics={onField("due")} />

                    {shape.plan && planFields}
                    {shape.seen && seenFields}
                    {acceptanceRequired && acceptanceField}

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
                    {/* Hidden, not unmounted: it applies the template the panel was opened with. */}
                    <div hidden={!more}>
                        <TemplateMenu
                            draft={draft}
                            value={template}
                            start={prefill.template}
                            onApply={(next, id) => {
                                setDraft(next);
                                setTemplate(id);
                            }}
                        />
                    </div>
                    {more && (
                        <div className="flex flex-col gap-3" data-create-more="">
                            {!shape.plan && planFields}
                            {!shape.seen && seenFields}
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
                            label="Create more"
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
                        {busy ? "Creating…" : active ? "Create and claim" : "Create"}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}

/** The parent as a chip that opens the item picker; a >token in the title locks it. */
const ParentChip = forwardRef<
    HTMLButtonElement,
    {
        project: string;
        value: string | undefined;
        title: string | undefined;
        locked: boolean;
        lockedWhy: string | undefined;
        hint: string | undefined;
        onPick: (ref: string) => void;
    }
>(function ParentChip({ project, value, title, locked, lockedWhy, hint, onPick }, ref) {
    return (
        <ItemPickerPopover
            label="Pick a parent"
            project={project === "" ? undefined : project}
            ready
            trigger={
                <CreateChip
                    ref={ref}
                    empty={value === undefined}
                    disabled={locked}
                    title={lockedWhy}
                    hint={hint}
                    aria-label="Parent"
                >
                    <FolderTree aria-hidden="true" className="size-3.5 flex-none" />
                    {value === undefined ? (
                        "Top level"
                    ) : (
                        <>
                            <span className="work-ref flex-none">{value}</span>
                            <span className="min-w-0 truncate">{title ?? ""}</span>
                        </>
                    )}
                </CreateChip>
            }
            onPick={async (picked) => onPick(picked)}
        />
    );
});
