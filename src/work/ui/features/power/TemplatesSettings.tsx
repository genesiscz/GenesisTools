/**
 * The Templates group of the Settings page (M1-15): every template the create dialog offers, the built-ins marked;
 * a template can be used, changed, copied for one project, or removed. Changing a built-in saves a copy under its id.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { LabelSelect, TYPES_TO_MAKE } from "@app/work/ui/components/LabelSelect";
import { TagPicker } from "@app/work/ui/components/pickers";
import { isItemType } from "@app/work/ui/features/create/draft";
import { openCreate } from "@app/work/ui/lib/create";
import { workQuery } from "@app/work/ui/lib/hooks";
import { pushUndo } from "@app/work/ui/lib/undo";
import { SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { useRef, useState } from "react";
import { reasonsOf } from "./run";
import { BUILT_IN_TEMPLATES, isBuiltIn, newTemplateId, type WorkTemplate } from "./templates";
import { useTemplates } from "./use-templates";
import { WhyOff } from "./WhyOff";

const NOT_JUDGED = "none";
/** The project choice of a template for every project. */
const EVERY_PROJECT = "*";

export function TemplatesSettings() {
    const { saved, save, revert } = useTemplates();
    const [editing, setEditing] = useState<WorkTemplate>();
    const [failure, setFailure] = useState<string>();
    const savedIds = new Set(saved.map((template) => template.id));
    const shown = [...saved, ...BUILT_IN_TEMPLATES.filter((template) => !savedIds.has(template.id))];

    const saving = useRef(false);
    /** While a write runs the draft and the choice of template stay as they are: its end closes the editor. */
    const [pending, setPending] = useState(false);

    const write = async (next: WorkTemplate[], label: string): Promise<boolean> => {
        const before = saved;
        setFailure(undefined);
        setPending(true);

        try {
            await save(next);
            pushUndo({ label, undo: () => revert(next, before) });
            return true;
        } catch (error) {
            setFailure(reasonsOf(error));
            return false;
        } finally {
            setPending(false);
        }
    };

    const remove = (template: WorkTemplate): void => {
        void write(
            saved.filter((entry) => entry.id !== template.id),
            isBuiltIn(template.id)
                ? `Template "${template.name}" back to its built-in form`
                : `Template "${template.name}" removed`
        );
    };

    return (
        <div className="flex flex-col gap-2 px-[var(--work-pad-x)] py-2" data-power-templates="">
            <p className="m-0 text-[0.8125rem] text-muted-foreground">
                The create dialog offers these in its Template menu; a template for one project shows only there. They
                are kept in the work store, so every browser sees the same list.
            </p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {shown.map((template) => (
                    <li
                        key={template.id}
                        className="flex flex-wrap items-center gap-2 text-[0.8125rem]"
                        data-template={template.id}
                    >
                        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                            <span className="min-w-0 truncate" title={template.name}>
                                {template.name}
                            </span>
                            <LabelChip kind="type" value={template.type} />
                            {template.project === undefined ? (
                                <span className="text-xs text-muted-foreground">every project</span>
                            ) : (
                                <LabelChip kind="project" value={template.project} />
                            )}
                            {isBuiltIn(template.id) && (
                                <span className="text-xs text-muted-foreground">
                                    {savedIds.has(template.id) ? "built-in, changed" : "built-in"}
                                </span>
                            )}
                        </span>
                        <Button
                            variant="quiet"
                            size="sm"
                            onClick={() =>
                                openCreate({ project: template.project, type: template.type, template: template.id })
                            }
                        >
                            Use
                        </Button>
                        <Button variant="quiet" size="sm" disabled={pending} onClick={() => setEditing(template)}>
                            Change
                        </Button>
                        {savedIds.has(template.id) && (
                            <Button variant="quiet" size="sm" disabled={pending} onClick={() => remove(template)}>
                                {isBuiltIn(template.id) ? "Reset" : "Remove"}
                            </Button>
                        )}
                    </li>
                ))}
            </ul>
            {editing === undefined ? (
                <Button
                    variant="secondary"
                    size="sm"
                    className="self-start"
                    disabled={pending}
                    onClick={() => setEditing({ id: "", name: "", type: "task", fields: {} })}
                >
                    New template
                </Button>
            ) : (
                <TemplateEditor
                    key={editing.id}
                    template={editing}
                    pending={pending}
                    onCancel={() => setEditing(undefined)}
                    onSave={(next) => {
                        const id =
                            next.id === ""
                                ? newTemplateId(
                                      next.name,
                                      shown.map((entry) => entry.id)
                                  )
                                : next.id;
                        const stored = { ...next, id };
                        const list = saved.some((entry) => entry.id === id)
                            ? saved.map((entry) => (entry.id === id ? stored : entry))
                            : [...saved, stored];

                        if (saving.current) {
                            return;
                        }

                        // The editor keeps the draft until the store took it.
                        saving.current = true;
                        void write(list, `Template "${stored.name}" saved`).then((saved) => {
                            saving.current = false;

                            if (saved) {
                                setEditing(undefined);
                            }
                        });
                    }}
                />
            )}
            {failure !== undefined && (
                <InlineError
                    error={`Not saved: the templates keep their last saved form. ${failure}`}
                    className="m-0"
                />
            )}
        </div>
    );
}

function TemplateEditor({
    template,
    pending,
    onSave,
    onCancel,
}: {
    template: WorkTemplate;
    pending: boolean;
    onSave: (template: WorkTemplate) => void;
    onCancel: () => void;
}) {
    const projects = useQuery(workQuery("projects", {}));
    const [draft, setOwnDraft] = useState(template);
    // The open list of a picker is no form control, so `disabled` does not reach it: a change during a save stops here.
    const setDraft: typeof setOwnDraft = (next) => {
        if (!pending) {
            setOwnDraft(next);
        }
    };
    const fields = draft.fields;
    const setFields = (patch: Partial<WorkTemplate["fields"]>): void =>
        setDraft((old) => ({ ...old, fields: { ...old.fields, ...patch } }));
    const text = (value: string): string | undefined => (value === "" ? undefined : value);

    return (
        <form
            className="flex flex-col gap-3 rounded-md border border-border/70 p-3"
            aria-label="Template"
            onSubmit={(event) => {
                event.preventDefault();

                if (draft.name.trim() !== "") {
                    onSave({ ...draft, name: draft.name.trim() });
                }
            }}
        >
            {/* `contents` keeps the form's own layout; `disabled` stops every control in it. */}
            <fieldset className="contents" disabled={pending}>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Input
                        label="Name"
                        value={draft.name}
                        autoFocus
                        onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    />
                    <LabelSelect
                        kind="type"
                        label="Type"
                        value={draft.type}
                        values={TYPES_TO_MAKE}
                        onChange={(value) => {
                            if (isItemType(value)) {
                                setDraft({ ...draft, type: value });
                            }
                        }}
                    />
                    <LabelSelect
                        kind="project"
                        label="Project"
                        value={draft.project ?? EVERY_PROJECT}
                        values={projects.data ?? []}
                        none={{ value: EVERY_PROJECT, label: "Every project" }}
                        allowNew
                        onChange={(next) => {
                            const project = next.trim();
                            const { project: _old, ...rest } = draft;
                            setDraft(project === EVERY_PROJECT || project === "" ? rest : { ...rest, project });
                        }}
                    />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Input
                        label="Title starts with"
                        value={fields.title ?? ""}
                        placeholder="Bug: "
                        onChange={(event) => setFields({ title: text(event.target.value) })}
                    />
                    <LabelSelect
                        kind="severity"
                        label="Severity"
                        value={fields.severity ?? NOT_JUDGED}
                        values={SEVERITIES}
                        none={{ value: NOT_JUDGED, label: "Not set" }}
                        onChange={(value) => setFields({ severity: SEVERITIES.find((severity) => severity === value) })}
                    />
                </div>
                <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">Tags</span>
                    <TagPicker
                        project={draft.project}
                        value={fields.tags ?? []}
                        onChange={(tags) => setFields({ tags: tags.length > 0 ? tags : undefined })}
                    />
                </div>
                <Textarea
                    label="Text"
                    rows={4}
                    value={fields.body ?? ""}
                    onChange={(event) => setFields({ body: text(event.target.value) })}
                />
                <Textarea
                    label="Acceptance"
                    rows={3}
                    value={fields.acceptance ?? ""}
                    onChange={(event) => setFields({ acceptance: text(event.target.value) })}
                />
                <div className="flex gap-2">
                    <Button type="submit" variant="primary" size="sm" disabled={draft.name.trim() === ""}>
                        Save template
                    </Button>
                    <Button variant="ghost" size="sm" onClick={onCancel}>
                        Cancel
                    </Button>
                    <WhyOff why={draft.name.trim() === "" ? "Give the template a name first." : undefined} />
                </div>
            </fieldset>
        </form>
    );
}
