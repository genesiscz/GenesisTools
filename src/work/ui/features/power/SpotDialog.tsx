/**
 * "I saw this" (M1-25): file a spotted item from the dashboard with where, why and what a user sees, as `tools work
 * spot` does. The similar items of the project show while the title is typed (M3-17); "Seen again" comments on one of
 * them instead of filing a second report.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { LabelSelect } from "@app/work/ui/components/LabelSelect";
import { ItemPickerPopover } from "@app/work/ui/components/pickers";
import { isSeverity } from "@app/work/ui/features/create/draft";
import { callWork } from "@app/work/ui/lib/api";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { useItem, workKeys, workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { pushUndo, type UndoEntry } from "@app/work/ui/lib/undo";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useState } from "react";
import { recordOf } from "./replies";
import { madeNote, reasonsOf, UNDO_DROP_WHY, useOpenItem } from "./run";
import { SimilarItems } from "./SimilarItems";
import { WhyOff } from "./WhyOff";

const SPOT_TYPES = ["bug", "incident", "risk", "limit", "idea", "cleanup", "test", "task"] as const;
type SpotType = (typeof SPOT_TYPES)[number];
const NOT_JUDGED = "none";

function isSpotType(value: string): value is SpotType {
    return (SPOT_TYPES as readonly string[]).includes(value);
}

export function SpotDialog({
    project: startProject,
    title: startTitle,
    onClose,
}: {
    project?: string;
    title?: string;
    onClose: () => void;
}) {
    const client = useQueryClient();
    const openItem = useOpenItem();
    const projects = useQuery(workQuery("projects", {}));
    const [project, setProject] = useState(startProject ?? "");
    // The typed text survives Escape, a click outside, Cancel and a reload; a filed spot or a comment clears it.
    const kept = useKeptFields(
        `spot:${startProject ?? ""}`,
        { title: startTitle ?? "", where: "", why: "", userSees: "" },
        startTitle !== undefined
    );
    const { title, where, why, userSees } = kept.values;
    const [type, setType] = useState<SpotType>("bug");
    const [severity, setSeverity] = useState<string>(NOT_JUDGED);
    const [existedBefore, setExistedBefore] = useState(false);
    const [production, setProduction] = useState(false);
    const [during, setDuring] = useState<string>();
    const duringItem = useItem(during);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const blocked = busy || title.trim() === "" || project === "";
    const whyOff = busy
        ? undefined
        : title.trim() === ""
          ? "Write what you saw first."
          : project === ""
            ? "Pick a project first."
            : undefined;

    const words = (): string =>
        [
            `Seen again from the dashboard: ${title.trim()}`,
            where.trim() === "" ? undefined : `Where: ${where.trim()}`,
            why.trim() === "" ? undefined : `Why: ${why.trim()}`,
            userSees.trim() === "" ? undefined : `What a user sees: ${userSees.trim()}`,
        ]
            .filter((line) => line !== undefined)
            .join("\n");

    const seenAgain = async (ref: string, rowProject: string): Promise<void> => {
        setBusy(true);
        setFailure(undefined);

        try {
            await writeWork(client, "comment", { params: { ref, text: words() }, call: { project: rowProject } });
            madeNote("Added as a comment on the item you found", () => openItem(ref, rowProject));
            kept.clear();
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        } finally {
            setBusy(false);
        }
    };

    const spot = async (): Promise<void> => {
        if (blocked) {
            return;
        }

        setBusy(true);
        setFailure(undefined);

        try {
            const reply = await writeWork(client, "spot", {
                params: {
                    title: title.trim(),
                    type,
                    ...(where.trim() === "" ? {} : { where: where.trim() }),
                    ...(why.trim() === "" ? {} : { why: why.trim() }),
                    ...(userSees.trim() === "" ? {} : { userSees: userSees.trim() }),
                    ...(isSeverity(severity) ? { severity } : {}),
                    ...(existedBefore ? { existedBefore } : {}),
                    ...(production ? { production } : {}),
                    ...(during === undefined ? {} : { during }),
                },
                call: { project },
            });
            const items = recordOf(reply.data).items;
            const made = Array.isArray(items) ? recordOf(items[0]).id : undefined;
            const ref = typeof made === "string" ? made : undefined;

            let undo: UndoEntry | undefined;

            if (ref !== undefined) {
                undo = {
                    label: `Spotted "${title.trim()}"`,
                    undo: async () => {
                        await callWork("drop", { refs: [ref], why: UNDO_DROP_WHY }, { project });
                        void client.invalidateQueries({ queryKey: workKeys.all });
                    },
                };
                pushUndo(undo);
            }

            madeNote(
                `Filed "${title.trim()}" as spotted; it waits in triage`,
                ref === undefined ? undefined : () => openItem(ref, project),
                undo
            );
            kept.clear();
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        } finally {
            setBusy(false);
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
            title="Spot a thing you saw"
            description={`It lands as spotted and waits in triage, like ${toolCommand("work", "spot")}.`}
            data-e2e="work-power-spot"
        >
            <form
                className="flex min-h-0 flex-col"
                onSubmit={(event) => {
                    event.preventDefault();
                    void spot();
                }}
            >
                <ModalBody>
                    <KeptLine field={kept} words="Not filed yet: your spot from" discardTitle="Empty the fields" />
                    <Input
                        label="What you saw"
                        value={title}
                        autoFocus
                        placeholder="The invoice PDF cuts the total on a narrow screen"
                        onChange={(event) => kept.set({ title: event.target.value })}
                    />
                    <SimilarItems
                        project={project}
                        title={title}
                        action={(row) => (
                            <button
                                type="button"
                                className="work-link flex-none"
                                disabled={busy}
                                title="Add what you saw as a comment there instead of a new item"
                                onClick={() => void seenAgain(row.ref, row.project)}
                            >
                                Seen again
                            </button>
                        )}
                    />
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <LabelSelect
                            kind="project"
                            label="Project"
                            value={project}
                            values={projects.data ?? []}
                            placeholder="Pick a project"
                            allowNew
                            onChange={(next) => setProject(next.trim())}
                        />
                        <LabelSelect
                            kind="type"
                            label="Kind"
                            value={type}
                            values={SPOT_TYPES}
                            onChange={(value) => {
                                if (isSpotType(value)) {
                                    setType(value);
                                }
                            }}
                        />
                        <LabelSelect
                            kind="severity"
                            label="Severity"
                            value={severity}
                            values={SEVERITIES}
                            none={{ value: NOT_JUDGED, label: "Not judged" }}
                            onChange={setSeverity}
                        />
                    </div>
                    <Input
                        label="Where"
                        value={where}
                        placeholder="src/invoice/pdf.ts:42, or the screen"
                        onChange={(event) => kept.set({ where: event.target.value })}
                    />
                    <Textarea
                        label="Why it is wrong"
                        rows={2}
                        value={why}
                        onChange={(event) => kept.set({ why: event.target.value })}
                    />
                    <Textarea
                        label="What a user sees"
                        rows={2}
                        value={userSees}
                        onChange={(event) => kept.set({ userSees: event.target.value })}
                    />
                    <div className="flex flex-wrap items-center gap-4">
                        <Checkbox
                            label="It existed before"
                            checked={existedBefore}
                            onCheckedChange={(next) => setExistedBefore(next === true)}
                        />
                        <Checkbox
                            label="A live user can hit it"
                            checked={production}
                            onCheckedChange={(next) => setProduction(next === true)}
                        />
                        <span className="flex items-center gap-1 text-xs">
                            <span className="text-muted-foreground">Seen during</span>
                            <ItemPickerPopover
                                label="The task you were in"
                                project={project === "" ? undefined : project}
                                onPick={async (ref) => setDuring(ref)}
                                trigger={
                                    <button type="button" className="work-link h-7 px-1">
                                        {during === undefined ? "no task" : (duringItem.data?.item.title ?? during)}
                                    </button>
                                }
                            />
                        </span>
                    </div>
                    {failure !== undefined && <InlineError error={failure} className="m-0" />}
                </ModalBody>
                <ModalFooter hint={<WhyOff why={whyOff} />}>
                    <Button variant="ghost" onClick={onClose} disabled={busy}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" disabled={blocked}>
                        {busy ? "Filing…" : "File it"}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}
