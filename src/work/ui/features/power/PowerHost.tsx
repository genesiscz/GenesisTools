/**
 * Where the power dialogs live (W11): one host beside the create dialog registers the power commands for the command
 * menu (paste many, spot, templates, duplicate, follow-up, recheck, split, convert, promote, hand off) and shows the
 * dialog `openPower` asked for. An item command acts on the open item, or else on the one selected row.
 */
import { registerCommands, type WorkCommand } from "@app/work/ui/lib/commands";
import { openCreate } from "@app/work/ui/lib/create";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { useSelection } from "@app/work/ui/lib/selection";
import { useEffect } from "react";
import { toast } from "sonner";
import { ConvertDialog } from "./ConvertDialog";
import { PROMOTE_CHILDREN } from "./convert";
import { DuplicateDialog } from "./DuplicateDialog";
import { HandoffDialog } from "./HandoffDialog";
import { MergeDialog } from "./MergeDialog";
import { closePower, openPower, type PowerRequest, usePowerRequest } from "./open";
import { PasteDialog } from "./PasteDialog";
import { reasonsOf } from "./run";
import { SnoozeDialog } from "./SnoozeDialog";
import { SplitDialog } from "./SplitDialog";
import { SpotDialog } from "./SpotDialog";
import { templatesFor } from "./templates";
import { useTemplates } from "./use-templates";

export interface PowerHostProps {
    project?: string;
    item?: string;
    itemTitle?: string;
}

const GROUP_CREATE = "Create";
const GROUP_ITEM = "Item";

export function PowerHost({ project, item, itemTitle }: PowerHostProps) {
    const request = usePowerRequest();
    const selected = useSelection();
    const { saved } = useTemplates();
    const target = item ?? (selected.size === 1 ? [...selected][0] : undefined);
    const shown = useItem(target);
    const targetTitle = (target === item ? itemTitle : undefined) ?? shown.data?.item.title ?? target;
    const children = shown.data?.children.length ?? 0;
    const type = shown.data?.item.type;
    const snoozedUntil = shown.data?.item.fields.waitingFor?.until;
    const itemProject = shown.data?.item.project ?? project;
    const unsnooze = useWorkWrite("unsnooze");
    const handoffRefs = selected.size > 0 ? [...selected] : item !== undefined ? [item] : [];
    const templates = templatesFor(saved, project ?? "");
    const templateKey = templates.map((template) => `${template.id}:${template.name}`).join("|");
    const selectionKey = [...selected].join(" ");

    useEffect(() => {
        const commands: WorkCommand[] = [
            {
                id: "power-paste",
                title: "Add many items: paste a list, a checklist or a CSV",
                group: GROUP_CREATE,
                run: () => openPower({ kind: "paste", project: itemProject }),
            },
            {
                id: "power-spot",
                title: "Spot a bug or a thing you saw",
                group: GROUP_CREATE,
                // On an item's page the item's project is the place (X-18).
                run: () => openPower({ kind: "spot", project: itemProject }),
            },
            ...templates.map(
                (template): WorkCommand => ({
                    id: `create-template-${template.id}`,
                    title: `New from template: ${template.name}`,
                    group: GROUP_CREATE,
                    run: () =>
                        openCreate({
                            project: template.project ?? project,
                            type: template.type,
                            template: template.id,
                        }),
                })
            ),
        ];

        if (target !== undefined) {
            const named = `"${targetTitle ?? target}"`;
            commands.push(
                {
                    id: "power-paste-under",
                    title: `Add many items under ${named}`,
                    group: GROUP_CREATE,
                    run: () =>
                        openPower({ kind: "paste", project: shown.data?.item.project ?? project, parent: target }),
                },
                {
                    id: "power-duplicate",
                    title: `Duplicate ${named}`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "duplicate", ref: target, mode: "duplicate" }),
                },
                {
                    id: "power-follow-up",
                    title: `New follow-up of ${named}`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "duplicate", ref: target, mode: "follow-up" }),
                },
                {
                    id: "power-recheck",
                    title: `New recheck of ${named}`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "duplicate", ref: target, mode: "recheck" }),
                },
                {
                    id: "power-split",
                    title: `Split ${named} into parts`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "split", ref: target }),
                },
                {
                    id: "power-convert",
                    title: `Convert ${named} to another type`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "convert", ref: target }),
                },
                {
                    id: "power-snooze",
                    title: snoozedUntil === undefined ? `Snooze ${named} until a day` : `Move the snooze of ${named}`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "snooze", ref: target }),
                }
            );

            if (snoozedUntil !== undefined) {
                commands.push({
                    id: "power-unsnooze",
                    title: `Unsnooze ${named} now`,
                    group: GROUP_ITEM,
                    run: () =>
                        unsnooze.mutate(
                            { params: { ref: target }, call: { project: itemProject } },
                            { onError: (error) => toast.error(reasonsOf(error)) }
                        ),
                });
            }

            if (children >= PROMOTE_CHILDREN && type !== undefined && type !== "epic" && type !== "handoff") {
                commands.push({
                    id: "power-promote",
                    title: `Promote ${named} to epic (${children} children)`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "convert", ref: target, to: "epic" }),
                });
            }
        }

        if (handoffRefs.length > 0) {
            const what =
                handoffRefs.length === 1
                    ? `"${targetTitle ?? handoffRefs[0]}"`
                    : `the ${handoffRefs.length} selected items`;
            commands.push(
                {
                    id: "power-handoff",
                    title: `Hand off ${what}`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "handoff", refs: handoffRefs, mode: "new" }),
                },
                {
                    id: "power-add-to-handoff",
                    title: `Add ${what} to a handoff`,
                    group: GROUP_ITEM,
                    run: () => openPower({ kind: "handoff", refs: handoffRefs, mode: "add" }),
                }
            );
        }

        if (selected.size >= 2) {
            commands.push({
                id: "power-merge",
                title: `Mark the ${selected.size} selected items as duplicates`,
                group: GROUP_ITEM,
                run: () => openPower({ kind: "merge", refs: [...selected] }),
            });
        }

        return registerCommands(commands);
    }, [project, target, targetTitle, children, type, templateKey, selectionKey, snoozedUntil, itemProject]);

    return request === null ? null : <PowerDialog request={request} project={project} />;
}

function PowerDialog({ request, project }: { request: PowerRequest; project?: string }) {
    switch (request.kind) {
        case "paste":
            return (
                <PasteDialog
                    project={request.project ?? project}
                    parent={request.parent}
                    text={request.text}
                    onClose={closePower}
                />
            );
        case "duplicate":
            return <DuplicateDialog itemRef={request.ref} mode={request.mode} onClose={closePower} />;
        case "split":
            return (
                <SplitDialog
                    itemRef={request.ref}
                    selection={request.selection}
                    source={request.source}
                    onClose={closePower}
                />
            );
        case "convert":
            return <ConvertDialog itemRef={request.ref} to={request.to} onClose={closePower} />;
        case "handoff":
            return <HandoffDialog refs={request.refs} mode={request.mode} onClose={closePower} />;
        case "merge":
            return <MergeDialog refs={request.refs} onClose={closePower} />;
        case "spot":
            return <SpotDialog project={request.project ?? project} title={request.title} onClose={closePower} />;
        case "snooze":
            return <SnoozeDialog itemRef={request.ref} onClose={closePower} />;
    }
}
