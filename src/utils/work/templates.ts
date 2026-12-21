/**
 * Templates (M1-15): a named start for a new item, per type and per project, kept under the ui_state key
 * "work.templates" (`{ v: 1, templates }`). The dashboard's create dialog and `tools work add --template` read the
 * same list. Three built-in templates are always there; a saved template with a built-in's id takes its place.
 */
import { isRecord } from "@genesiscz/utils/object";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "./model/vocab";

function recordOf(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

function textOf(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" ? value : undefined;
}

export const WORK_TEMPLATES_KEY = "work.templates";

/** The fields a template fills; a template leaves every other field of the draft as it was. */
export interface TemplateFields {
    /** The start of the title, typed before the cursor ("Bug: "). */
    title?: string;
    body?: string;
    acceptance?: string;
    severity?: Severity;
    tags?: string[];
    where?: string;
    why?: string;
    userSees?: string;
    /** As the estimate field takes it: "3", "90m", "2d". */
    estimate?: string;
}

export interface WorkTemplate {
    id: string;
    name: string;
    type: ItemType;
    /** Only this project; none: every project. */
    project?: string;
    fields: TemplateFields;
}

export interface TemplatesDoc {
    v: 1;
    templates: WorkTemplate[];
}

export const BUILT_IN_TEMPLATES: readonly WorkTemplate[] = [
    {
        id: "bug-report",
        name: "Bug report",
        type: "bug",
        fields: {
            body: "Steps:\n1. \n\nExpected:\n\nActual:\n",
            acceptance: "- [ ] The steps no longer show the wrong result\n- [ ] A test covers it",
        },
    },
    {
        id: "feature-acceptance",
        name: "Feature with acceptance",
        type: "feature",
        fields: {
            body: "Why:\n\nWhat changes for the user:\n",
            acceptance: "- [ ] \n- [ ] \n- [ ] Documented where users look",
        },
    },
    {
        id: "test-case",
        name: "Test case",
        type: "test",
        fields: {
            title: "Test: ",
            body: "Given:\n\nWhen:\n\nThen:\n",
            acceptance: "- [ ] Runs in CI\n- [ ] Fails before the fix",
        },
    },
];

export function isBuiltIn(id: string): boolean {
    return BUILT_IN_TEMPLATES.some((template) => template.id === id);
}

function isItemType(value: unknown): value is ItemType {
    return typeof value === "string" && (ITEM_TYPES as readonly string[]).includes(value);
}

function isSeverity(value: unknown): value is Severity {
    return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

function fieldsOf(value: unknown): TemplateFields {
    const raw = recordOf(value);
    const tags = Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [];
    const fields: TemplateFields = {
        title: textOf(raw.title),
        body: textOf(raw.body),
        acceptance: textOf(raw.acceptance),
        severity: isSeverity(raw.severity) ? raw.severity : undefined,
        tags: tags.length > 0 ? tags : undefined,
        where: textOf(raw.where),
        why: textOf(raw.why),
        userSees: textOf(raw.userSees),
        estimate: typeof raw.estimate === "number" ? String(raw.estimate) : textOf(raw.estimate),
    };
    return Object.fromEntries(Object.entries(fields).filter(([, entry]) => entry !== undefined));
}

/** The saved templates of a "work.templates" value; an entry it cannot read is left out. */
export function parseTemplates(value: unknown): WorkTemplate[] {
    const list = recordOf(value).templates;

    if (!Array.isArray(list)) {
        return [];
    }

    return list.flatMap((entry): WorkTemplate[] => {
        const raw = recordOf(entry);
        const id = textOf(raw.id);
        const name = textOf(raw.name);

        if (id === undefined || name === undefined || !isItemType(raw.type)) {
            return [];
        }

        const project = textOf(raw.project);
        return [
            { id, name, type: raw.type, ...(project !== undefined ? { project } : {}), fields: fieldsOf(raw.fields) },
        ];
    });
}

/**
 * The templates the create dialog offers in a project: this project's own first, then the ones for every project,
 * then the built-ins a saved one did not replace. With a type, the templates of that type come first.
 */
export function templatesFor(saved: readonly WorkTemplate[], project: string, type?: ItemType): WorkTemplate[] {
    const own = saved.filter((template) => template.project === project && project !== "");
    const everywhere = saved.filter((template) => template.project === undefined);
    // Only a saved template this project shows replaces its built-in.
    const ids = new Set([...own, ...everywhere].map((template) => template.id));
    const builtIns = BUILT_IN_TEMPLATES.filter((template) => !ids.has(template.id));
    const all = [...own, ...everywhere, ...builtIns];
    return type === undefined
        ? all
        : [...all.filter((template) => template.type === type), ...all.filter((template) => template.type !== type)];
}

/** A new id for a saved template. */
export function newTemplateId(name: string, taken: readonly string[]): string {
    const base =
        name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "template";
    let id = base;

    for (let n = 2; taken.includes(id); n++) {
        id = `${base}-${n}`;
    }

    return id;
}

const HOURS_PER_DAY = 8;

/** Hours of an estimate as a person types it: "3", "3h", "90m", "2d" (a day is 8 hours), or undefined. */
export function parseEstimate(text: string): number | undefined {
    const match = /^(\d+(?:[.,]\d+)?)\s*(h|m|d)?$/i.exec(text.trim());

    if (match === null || match[1] === undefined) {
        return undefined;
    }

    const amount = Number(match[1].replace(",", "."));
    const unit = (match[2] ?? "h").toLowerCase();
    const hours = unit === "m" ? amount / 60 : unit === "d" ? amount * HOURS_PER_DAY : amount;
    const rounded = Math.round(hours * 100) / 100;
    return Number.isFinite(rounded) ? rounded : undefined;
}

/** The template a name or an id names in a project (case does not matter), or undefined. */
export function findTemplate(saved: readonly WorkTemplate[], project: string, named: string): WorkTemplate | undefined {
    const wanted = named.trim().toLowerCase();
    return templatesFor(saved, project).find(
        (template) => template.id.toLowerCase() === wanted || template.name.toLowerCase() === wanted
    );
}

/** The fields of an add the template fills; what the call names itself wins, and the template's title starts it. */
export interface TemplatedAdd {
    title: string;
    type: ItemType;
    body?: string;
    acceptance?: string;
    severity?: Severity;
    tags?: string[];
    where?: string;
    why?: string;
    userSees?: string;
    estimate?: number;
}

export function templatedAdd(
    template: WorkTemplate,
    given: { title: string; type?: ItemType } & Partial<Omit<TemplatedAdd, "title" | "type">>
): TemplatedAdd {
    const { fields } = template;
    const prefix = fields.title ?? "";
    const tags = [...(given.tags ?? [])];

    for (const tag of fields.tags ?? []) {
        if (!tags.some((known) => known.toLowerCase() === tag.toLowerCase())) {
            tags.push(tag);
        }
    }

    const estimate = given.estimate ?? (fields.estimate === undefined ? undefined : parseEstimate(fields.estimate));
    const out: TemplatedAdd = {
        title: prefix !== "" && !given.title.startsWith(prefix) ? `${prefix}${given.title}` : given.title,
        type: given.type ?? template.type,
        body: given.body ?? fields.body,
        acceptance: given.acceptance ?? fields.acceptance,
        severity: given.severity ?? fields.severity,
        tags: tags.length > 0 ? tags : undefined,
        where: given.where ?? fields.where,
        why: given.why ?? fields.why,
        userSees: given.userSees ?? fields.userSees,
        estimate,
    };
    return out;
}
