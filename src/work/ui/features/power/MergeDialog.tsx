/**
 * "Mark as duplicates" (M3-17, bulk): of the selected items one stays; each other one points to it as a duplicate and
 * is dropped with that reason, in one batch. Undo opens them again and takes the references back.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { cachedOutline, nodesFromCache } from "@app/work/ui/features/filters/BulkActions";
import { mergeChoice } from "@app/work/ui/features/filters/bulk";
import { callWork } from "@app/work/ui/lib/api";
import { workKeys } from "@app/work/ui/lib/hooks";
import { selection } from "@app/work/ui/lib/selection";
import { pushUndo } from "@app/work/ui/lib/undo";
import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useMemo, useState } from "react";
import type { BatchCall } from "./replies";
import { reasonsOf } from "./run";
import { WhyOff } from "./WhyOff";

/** The batch that marks every other item a duplicate of the kept one and drops it. */
export function mergeCalls(keep: string, others: readonly string[], keepTitle: string): BatchCall[] {
    return others.flatMap((ref): BatchCall[] => [
        { method: "link", params: { ref, kind: "duplicate-of", to: keep } },
        {
            method: "drop",
            params: { refs: [ref], why: `Duplicate of ${keep} ("${keepTitle}"), merged in the dashboard.` },
        },
    ]);
}

export function MergeDialog({ refs, onClose }: { refs: readonly string[]; onClose: () => void }) {
    const client = useQueryClient();
    const nodes = useMemo(
        () => [...nodesFromCache(client, mergeChoice(refs, cachedOutline(client))).values()],
        [client, refs]
    );
    const withChildren = nodes.some((node) => node.children > 0);
    const projects = new Set(nodes.map((node) => node.project));
    const [keep, setKeep] = useState(nodes[0]?.ref);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const kept = nodes.find((node) => node.ref === keep);
    const others = nodes.filter((node) => node.ref !== keep).map((node) => node.ref);
    const project = projects.size === 1 ? [...projects][0] : undefined;
    const blocked = busy || kept === undefined || others.length === 0 || project === undefined;
    const whyOff = busy
        ? undefined
        : projects.size > 1
          ? "The items are in several projects; see above."
          : others.length === 0
            ? "Select two or more items: one to keep, the others to mark."
            : undefined;

    const merge = async (): Promise<void> => {
        if (blocked || kept === undefined || project === undefined) {
            return;
        }

        setBusy(true);
        setFailure(undefined);

        try {
            const reply = await callWork("batch", { calls: mergeCalls(kept.ref, others, kept.title) }, { project });

            if (!reply.ok) {
                throw new Error(reply.diagnostics.map((diagnostic) => diagnostic.message).join(" "));
            }

            pushUndo({
                label: `Marked ${others.length} ${others.length === 1 ? "item" : "items"} as duplicates of "${kept.title}"`,
                undo: async () => {
                    await callWork(
                        "batch",
                        {
                            calls: others.flatMap((ref) => [
                                {
                                    method: "reopen",
                                    params: { ref, why: "Undone in the dashboard.", deliver: "never" },
                                },
                                { method: "unlink", params: { ref, kind: "duplicate-of", to: kept.ref } },
                            ]),
                        },
                        { project }
                    );
                    void client.invalidateQueries({ queryKey: workKeys.all });
                },
            });
            selection.clear();
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        } finally {
            setBusy(false);
            void client.invalidateQueries({ queryKey: workKeys.all });
        }
    };

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title="Mark as duplicates"
            description="The item you keep stays. Each other one points to it as a duplicate and is dropped with that reason."
            data-e2e="work-power-merge"
        >
            <ModalBody>
                {projects.size > 1 ? (
                    <p role="alert" className={`m-0 text-xs ${toneClass("warn")}`}>
                        The items are in {projects.size} projects; select duplicates of one project.
                    </p>
                ) : (
                    <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
                        <legend className="mb-1 text-xs text-muted-foreground">Keep</legend>
                        {nodes.map((node) => (
                            <label key={node.ref} className="flex items-center gap-2 text-[0.8125rem]">
                                <input
                                    type="radio"
                                    name="power-merge-keep"
                                    checked={keep === node.ref}
                                    onChange={() => setKeep(node.ref)}
                                />
                                <LabelIcon kind="type" value={node.type} className="size-3.5 flex-none" />
                                <span className="min-w-0 flex-1 truncate" title={node.title}>
                                    {node.title}
                                </span>
                                <span className="text-xs text-muted-foreground">{stateFace(node.state).label}</span>
                                <span className="work-ref">{node.ref}</span>
                            </label>
                        ))}
                    </fieldset>
                )}
                {withChildren && (
                    <p className="m-0 mt-2 text-xs text-muted-foreground" data-e2e="work-merge-children">
                        The children of these items stay as they are.
                    </p>
                )}
                {failure !== undefined && <InlineError error={failure} className="m-0" />}
            </ModalBody>
            <ModalFooter hint={<WhyOff why={whyOff} />}>
                <Button variant="ghost" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button variant="primary" disabled={blocked} onClick={() => void merge()}>
                    {busy ? "Marking…" : `Mark ${others.length} as duplicates`}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
