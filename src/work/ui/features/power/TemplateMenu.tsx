/**
 * The Template menu of the create dialog (M1-15): Blank, then the templates of the project. A pick fills the draft;
 * the place and the words already typed stay.
 */
import { ChoiceField } from "@app/work/ui/components/pickers/ChoiceField";
import type { CreateDraft } from "@app/work/ui/features/create/draft";
import { useEffect, useRef } from "react";
import { applyTemplate, templatesFor } from "./templates";
import { useTemplates } from "./use-templates";

const BLANK = "blank";

export function TemplateMenu({
    draft,
    value,
    start,
    onApply,
}: {
    draft: CreateDraft;
    /** The template picked last in this dialog. */
    value: string | undefined;
    /** The template the dialog was opened with. */
    start?: string;
    onApply: (draft: CreateDraft, id: string | undefined) => void;
}) {
    const { saved, loaded } = useTemplates();
    const templates = templatesFor(saved, draft.project);
    const applied = useRef(false);

    // The template the dialog was opened with fills the draft once, when its list is known.
    useEffect(() => {
        if (applied.current || start === undefined) {
            return;
        }

        const template = templates.find((entry) => entry.id === start);

        if (template !== undefined || loaded) {
            applied.current = true;

            if (template !== undefined) {
                onApply(applyTemplate(draft, template), template.id);
            }
        }
    });

    return (
        <ChoiceField
            label="Template"
            value={value ?? BLANK}
            options={[
                { value: BLANK, label: "Blank" },
                ...templates.map((template) => ({ value: template.id, label: template.name })),
            ]}
            onChange={(id) => {
                const template = templates.find((entry) => entry.id === id);
                onApply(template === undefined ? draft : applyTemplate(draft, template), template?.id);
            }}
        />
    );
}
