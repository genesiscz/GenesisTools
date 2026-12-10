/**
 * Templates (M1-15) in the create dialog. The list, its parser and the built-ins live in
 * `@genesiscz/utils/work/templates`, which `tools work add --template` reads too; this file fills a draft from one.
 */
import type { CreateDraft } from "@app/work/ui/features/create/draft";
import type { WorkTemplate } from "@genesiscz/utils/work/templates";

export {
    BUILT_IN_TEMPLATES,
    isBuiltIn,
    newTemplateId,
    parseTemplates,
    type TemplateFields,
    type TemplatesDoc,
    templatesFor,
    WORK_TEMPLATES_KEY,
    type WorkTemplate,
} from "@genesiscz/utils/work/templates";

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
