/**
 * The first-run start of an empty project (M1-15): the built-in templates as buttons, so the first bug, feature or
 * test begins with its outline.
 */
import { openCreate } from "@app/work/ui/lib/create";
import { BUILT_IN_TEMPLATES } from "./templates";

export function TemplateStarts({ project }: { project: string }) {
    return (
        <span className="flex flex-wrap items-center justify-center gap-2 text-xs" data-power-starts="">
            <span className="text-muted-foreground">Start from</span>
            {BUILT_IN_TEMPLATES.map((template) => (
                <button
                    key={template.id}
                    type="button"
                    className="work-link"
                    onClick={() => openCreate({ project, type: template.type, template: template.id })}
                >
                    {template.name}
                </button>
            ))}
        </span>
    );
}
