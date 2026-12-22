/**
 * The create dialog's state as plain data: what it starts from (the request, then the last choices in this
 * project), the `add` params it sends, and the fields a type asks for. No React here, so it is tested alone.
 */
import type { CreatePrefill } from "@app/work/ui/lib/create";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Diagnostic } from "@genesiscz/utils/output/reply";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
import { parseEstimate, type QuickAdd } from "./quick-add";

export interface CreateDraft {
    project: string;
    type: ItemType;
    /** The quick-add line: the title with its inline tokens. */
    text: string;
    parent?: string;
    severity?: Severity;
    tags: string[];
    for?: string;
    start?: string;
    due?: string;
    /** As typed: "3", "90m", "2d". */
    estimate: string;
    body: string;
    acceptance: string;
    where: string;
    why: string;
    userSees: string;
    cost: string;
    measured: string;
    production: boolean;
    /** The state the item should reach after the add: "active" claims it. */
    state?: string;
    /** Place the new item after this one in the manual order. */
    after?: string;
}

export type SpottedField = "where" | "why" | "userSees" | "cost" | "measured";

export const SPOTTED_LABEL: Record<SpottedField, string> = {
    where: "Where",
    why: "Why it matters",
    userSees: "What a user sees",
    cost: "Cost to do it now",
    measured: "Measured",
};

/** The types that are things someone saw: they ask for where, why and what a user sees. */
const SEEN_TYPES: ReadonlySet<ItemType> = new Set<ItemType>(["bug", "incident", "risk", "limit"]);
/** The types that hold other work: they ask for dates and an estimate. */
const CONTAINER_TYPES: ReadonlySet<ItemType> = new Set<ItemType>(["epic", "feature", "handoff"]);

const PLAN_FIELDS: ReadonlySet<string> = new Set(["start", "due", "estimate"]);

export interface TypeShape {
    /** Show where, why and what a user sees open. */
    seen: boolean;
    /** Show start, due and estimate open. */
    plan: boolean;
    /** Show acceptance open. */
    acceptance: boolean;
}

/**
 * The fields a type shows before "More fields" (M1-2, M3-33). A field the project requires always shows; a
 * recommended one shows its hint wherever it is.
 */
export function shapeOf(type: ItemType, required: readonly string[] = []): TypeShape {
    return {
        seen: SEEN_TYPES.has(type) || required.some((field) => field in SPOTTED_LABEL),
        plan: CONTAINER_TYPES.has(type) || required.some((field) => PLAN_FIELDS.has(field)),
        acceptance: required.includes("acceptance") || (!CONTAINER_TYPES.has(type) && !SEEN_TYPES.has(type)),
    };
}

export function isItemType(value: unknown): value is ItemType {
    return typeof value === "string" && (ITEM_TYPES as readonly string[]).includes(value);
}

export function isSeverity(value: unknown): value is Severity {
    return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

/** The last choices of the create dialog, per project; the project last used sits at the top level. */
export interface LastUsed {
    v: 1;
    project?: string;
    projects: Record<string, { type?: ItemType; parent?: string; tags?: string[]; for?: string }>;
}

export const LAST_USED_KEY = "gt-work-create-last";

export function parseLastUsed(raw: string | null): LastUsed {
    const empty: LastUsed = { v: 1, projects: {} };

    if (raw === null) {
        return empty;
    }

    try {
        const value: unknown = SafeJSON.parse(raw);

        if (typeof value !== "object" || value === null || !("projects" in value)) {
            return empty;
        }

        const projects: LastUsed["projects"] = {};
        const source = value.projects;

        if (typeof source === "object" && source !== null) {
            for (const [name, entry] of Object.entries(source)) {
                if (typeof entry !== "object" || entry === null) {
                    continue;
                }

                const record: Record<string, unknown> = Object.fromEntries(Object.entries(entry));
                projects[name] = {
                    type: isItemType(record.type) ? record.type : undefined,
                    parent: typeof record.parent === "string" ? record.parent : undefined,
                    tags: Array.isArray(record.tags)
                        ? record.tags.filter((tag): tag is string => typeof tag === "string")
                        : undefined,
                    for: typeof record.for === "string" ? record.for : undefined,
                };
            }
        }

        const project = "project" in value && typeof value.project === "string" ? value.project : undefined;
        return { v: 1, project, projects };
    } catch (error) {
        console.debug("[work] unreadable last create choices", error);
        return empty;
    }
}

/** The new record after a create: the project, its type, its parent and its tags become the next defaults. */
export function rememberCreate(last: LastUsed, draft: CreateDraft, parent: string | undefined): LastUsed {
    return {
        v: 1,
        project: draft.project,
        projects: {
            ...last.projects,
            [draft.project]: {
                type: draft.type,
                parent,
                tags: draft.tags.length > 0 ? draft.tags : undefined,
                for: draft.for,
            },
        },
    };
}

/**
 * The draft a request opens with. The request wins; then this project's last choices (M1-28); then a task at the
 * top level. A request that names a project but no parent does not take the last parent of that project, because
 * the place it was opened from (a board column, an empty view) already says where the item goes.
 */
export function initialDraft(prefill: CreatePrefill, last: LastUsed, fallbackProject: string | undefined): CreateDraft {
    const project = prefill.project ?? fallbackProject ?? last.project ?? "";
    const remembered = last.projects[project] ?? {};
    const placed = prefill.parent !== undefined || prefill.after !== undefined || prefill.project !== undefined;

    return {
        project,
        type: isItemType(prefill.type) ? prefill.type : (remembered.type ?? "task"),
        text: prefill.title ?? "",
        parent: prefill.parent ?? (placed ? undefined : remembered.parent),
        severity: isSeverity(prefill.severity) ? prefill.severity : undefined,
        tags: prefill.tags ?? [],
        for: remembered.for !== undefined && prefill.project === undefined ? remembered.for : undefined,
        due: prefill.due,
        estimate: "",
        body: "",
        acceptance: "",
        where: "",
        why: "",
        userSees: "",
        cost: "",
        measured: "",
        production: false,
        state: prefill.state,
        after: prefill.after,
    };
}

/** The words a person types into the dialog. A draft with none of them is not worth keeping (W-02). */
const TYPED_FIELDS = [
    "text",
    "body",
    "acceptance",
    "where",
    "why",
    "userSees",
    "cost",
    "measured",
    "estimate",
] as const;

/** True when the dialog holds words the person typed, so a close keeps them or asks first. */
export function hasTypedWords(draft: CreateDraft): boolean {
    return TYPED_FIELDS.some((field) => draft[field].trim().length > 0);
}

/** The tab's session storage key of the dialog that was closed with typed words in it. */
export const KEPT_CREATE_KEY = "gt-work-create-draft:v1";

export interface KeptCreate {
    v: 1;
    /** When it was kept last (ISO). */
    ts: string;
    draft: CreateDraft;
}

function textOf(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/**
 * The kept dialog from its stored text, on top of `base` (the draft the request would open with): a field of another
 * shape keeps the base's value, and another version or no typed words read as nothing.
 */
export function parseKeptCreate(raw: string | null, base: CreateDraft): KeptCreate | null {
    if (raw === null) {
        return null;
    }

    let stored: unknown;

    try {
        stored = SafeJSON.parse(raw);
    } catch (error) {
        console.debug("[work create] the kept dialog cannot be read", error);
        return null;
    }

    if (typeof stored !== "object" || stored === null || Reflect.get(stored, "v") !== 1) {
        return null;
    }

    const ts = textOf(Reflect.get(stored, "ts"));
    const kept: unknown = Reflect.get(stored, "draft");

    if (ts === undefined || typeof kept !== "object" || kept === null) {
        return null;
    }

    const field = (name: string): unknown => Reflect.get(kept, name);
    const words = (name: (typeof TYPED_FIELDS)[number] | "project"): string => textOf(field(name)) ?? base[name];
    const optional = (name: "parent" | "for" | "start" | "due" | "state" | "after"): string | undefined =>
        textOf(field(name)) ?? base[name];
    // The place the dialog opens for wins over the kept one, as the native sheet's `opening`: a dialog opened in another
    // project keeps the typed words but takes its project and parent from `base`, so Create never files them where the
    // person no longer looks. The kept parent stays only in the same project when `base` names none.
    const keptProject = words("project");
    const project = base.project === "" ? keptProject : base.project;
    const parent = keptProject === project ? (base.parent ?? textOf(field("parent"))) : base.parent;
    const type = field("type");
    const severity = field("severity");
    const tags = field("tags");
    const production = field("production");
    const draft: CreateDraft = {
        ...base,
        project,
        type: isItemType(type) ? type : base.type,
        text: words("text"),
        parent,
        severity: isSeverity(severity) ? severity : base.severity,
        tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : base.tags,
        for: optional("for"),
        start: optional("start"),
        due: optional("due"),
        estimate: words("estimate"),
        body: words("body"),
        acceptance: words("acceptance"),
        where: words("where"),
        why: words("why"),
        userSees: words("userSees"),
        cost: words("cost"),
        measured: words("measured"),
        production: typeof production === "boolean" ? production : base.production,
        state: optional("state"),
        // The kept anchor of the order is an item of the kept project: another project drops it, as it drops the parent.
        after: keptProject === project ? optional("after") : base.after,
    };

    return hasTypedWords(draft) ? { v: 1, ts, draft } : null;
}

/** The fields the draft and its quick-add tokens set together: a token wins over the field it names. */
export interface MergedDraft {
    title: string;
    type: ItemType;
    severity?: Severity;
    tags: string[];
    for?: string;
    due?: string;
    estimate?: number;
}

export function mergeQuick(draft: CreateDraft, quick: QuickAdd): MergedDraft {
    const tags = [...draft.tags];

    for (const tag of quick.tags) {
        if (!tags.some((known) => known.toLowerCase() === tag.toLowerCase())) {
            tags.push(tag);
        }
    }

    return {
        title: quick.title,
        type: quick.type ?? draft.type,
        severity: quick.severity ?? draft.severity,
        tags,
        for: quick.for ?? draft.for,
        due: quick.due ?? draft.due,
        estimate: quick.estimate ?? parseEstimate(draft.estimate),
    };
}

function filled(value: string): string | undefined {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
}

/** The params of the one `add` call; an empty field is left out, so the store keeps its default. */
export function addParams(
    draft: CreateDraft,
    merged: MergedDraft,
    parent: string | undefined
): Record<string, unknown> {
    const params: Record<string, unknown> = {
        title: merged.title,
        type: merged.type,
        parent,
        severity: merged.severity,
        tags: merged.tags.length > 0 ? merged.tags : undefined,
        for: merged.for,
        start: draft.start,
        due: merged.due,
        estimate: merged.estimate,
        body: filled(draft.body),
        acceptance: filled(draft.acceptance),
        where: filled(draft.where),
        why: filled(draft.why),
        userSees: filled(draft.userSees),
        cost: filled(draft.cost),
        measured: filled(draft.measured),
        production: draft.production ? true : undefined,
    };

    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** The one-line preview of what Enter makes: "Bug · High · billing, perf · due Fri 11 Dec · for ana". */
export function previewWords(merged: MergedDraft, labels: { type: string; severity?: string; due?: string }): string {
    const parts = [labels.type];

    if (labels.severity !== undefined) {
        parts.push(labels.severity);
    }

    if (merged.tags.length > 0) {
        parts.push(merged.tags.join(", "));
    }

    if (labels.due !== undefined) {
        parts.push(`due ${labels.due}`);
    }

    if (merged.for !== undefined) {
        parts.push(`for ${merged.for}`);
    }

    if (merged.estimate !== undefined) {
        parts.push(`${merged.estimate} h`);
    }

    return parts.join(" · ");
}

/** How high a type sits: a child should not sit above its parent. Every other type is a leaf (0). */
const TYPE_LEVEL: Partial<Record<ItemType, number>> = { epic: 3, handoff: 3, feature: 2 };

export interface SoftWarningInput {
    merged: MergedDraft;
    parentType?: string;
    /** The titles of the parent's open children (or the top level), to spot a duplicate. */
    siblings: readonly string[];
    /** Today as YYYY-MM-DD. */
    today: string;
}

function normalTitle(title: string): string {
    return title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/**
 * The warnings the store does not give (M1-9): a child above its parent, a due day already past, an estimate of 0,
 * the same title as an open sibling. They warn and never block; the store's own warnings come from the dry run.
 */
export function softWarnings({ merged, parentType, siblings, today }: SoftWarningInput): Diagnostic[] {
    const warnings: Diagnostic[] = [];
    const own = TYPE_LEVEL[merged.type] ?? 0;
    const above = isItemType(parentType) ? (TYPE_LEVEL[parentType] ?? 0) : undefined;

    if (above !== undefined && own >= above && own > 0) {
        warnings.push({
            code: "TYPE_ABOVE_PARENT",
            severity: "warning",
            field: "parent",
            message: `Type ${merged.type} under type ${parentType}: a child usually sits below its parent.`,
        });
    }

    if (merged.due !== undefined && merged.due < today) {
        warnings.push({ code: "DUE_PAST", severity: "warning", field: "due", message: "The due day is already past." });
    }

    if (merged.estimate === 0) {
        warnings.push({
            code: "ESTIMATE_ZERO",
            severity: "warning",
            field: "estimate",
            message: "An estimate of 0 hours.",
        });
    }

    const title = normalTitle(merged.title);

    if (title !== "" && siblings.some((sibling) => normalTitle(sibling) === title)) {
        warnings.push({
            code: "DUPLICATE_SIBLING",
            severity: "warning",
            field: "title",
            message: "An open item beside it has the same title.",
        });
    }

    return warnings;
}

/** A short ref-like word: the dialog takes it as a ref before it searches titles. */
export function looksLikeRef(text: string): boolean {
    return /^[a-z]+_[a-z0-9]{4,}$/i.test(text) || /^[A-Z][A-Z0-9]*-\d+$/.test(text);
}
