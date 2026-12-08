/**
 * Templates (M1-15): a named start for the create dialog, per type and per project, kept on the server under
 * "work.templates" (`{ v: 1, templates }`), so every browser and a later CLI flag can read the same list. Three
 * built-in templates are always there; a saved template with a built-in's id takes its place.
 */
import type { CreateDraft } from "@app/work/ui/features/create/draft";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
import { recordOf, textOf } from "./replies";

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
    const ids = new Set(saved.map((template) => template.id));
    const builtIns = BUILT_IN_TEMPLATES.filter((template) => !ids.has(template.id));
    const all = [...own, ...everywhere, ...builtIns];
    return type === undefined
        ? all
        : [...all.filter((template) => template.type === type), ...all.filter((template) => template.type !== type)];
}

/** The draft with the template's type and fields; the place (project, parent) and the typed title words stay. */
export function applyTemplate(draft: CreateDraft, template: WorkTemplate): CreateDraft {
    const { fields } = template;
    const prefix = fields.title ?? "";
    const tags = [...draft.tags];

    for (const tag of fields.tags ?? []) {
        if (!tags.some((known) => known.toLowerCase() === tag.toLowerCase())) {
            tags.push(tag);
        }
    }

    return {
        ...draft,
        type: template.type,
        text: prefix !== "" && !draft.text.startsWith(prefix) ? `${prefix}${draft.text}` : draft.text,
        severity: fields.severity ?? draft.severity,
        tags,
        body: fields.body ?? draft.body,
        acceptance: fields.acceptance ?? draft.acceptance,
        where: fields.where ?? draft.where,
        why: fields.why ?? draft.why,
        userSees: fields.userSees ?? draft.userSees,
        estimate: fields.estimate ?? draft.estimate,
    };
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
