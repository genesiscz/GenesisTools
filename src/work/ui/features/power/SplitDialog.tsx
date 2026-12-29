/**
 * "Split…" (M1-18): the acceptance and text lines with check boxes; the picked ones become children, or one new
 * item beside or under the source, and leave the source in the same batch. Undo drops the new items and puts the
 * source's text back.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { LabelSelect, TYPES_TO_MAKE } from "@app/work/ui/components/LabelSelect";
import { ChoiceField } from "@app/work/ui/components/pickers/ChoiceField";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { restoreEdit, useItem, workKeys, writtenValues } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useState } from "react";
import { openPower } from "./open";
import { recordOf } from "./replies";
import { madeNote, reasonsOf, runBatch, useOpenItem } from "./run";
import { linesInSelection, type SplitPlan, type SplitSource, splitCalls, splitLines } from "./split";

interface SplitStart {
    /** Text picked with a right click: its lines start picked. */
    selection?: string;
    source?: SplitSource;
}

export function SplitDialog({ itemRef, onClose, ...start }: { itemRef: string; onClose: () => void } & SplitStart) {
    const item = useItem(itemRef);
    return item.data === undefined ? null : <SplitForm data={item.data} onClose={onClose} {...start} />;
}

const SOURCE_LABEL = { acceptance: "Acceptance", body: "Text" } as const;

function SplitForm({ data, onClose, selection, source: from }: { data: ShowResult; onClose: () => void } & SplitStart) {
    const client = useQueryClient();
    const openItem = useOpenItem();
    const source = data.item;
    const lines = splitLines(source);
    const [picked, setPicked] = useState<ReadonlySet<string>>(() =>
        selection === undefined ? new Set() : linesInSelection(lines, selection, from)
    );
    const [mode, setMode] = useState<SplitPlan["mode"]>("children");
    const [childType, setChildType] = useState("task");
    const kept = useKeptFields(`split:${source.id}`, { title: `${source.title} (part 2)` });
    const { title } = kept.values;
    const [place, setPlace] = useState<SplitPlan["place"]>("sibling");
    const [removeMoved, setRemoveMoved] = useState(true);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const parent = data.ancestors.at(-1)?.ref;
    const blocked = busy || picked.size === 0 || (mode === "one" && title.trim() === "");
    const whyOff =
        !busy && picked.size > 0 && mode === "one" && title.trim() === ""
            ? "Write the title of the new item first."
            : undefined;

    const toggle = (id: string, on: boolean): void => {
        const next = new Set(picked);

        if (on) {
            next.add(id);
        } else {
            next.delete(id);
        }

        setPicked(next);
    };

    const split = async (): Promise<void> => {
        if (blocked) {
            return;
        }

        setBusy(true);
        setFailure(undefined);
        const plan: SplitPlan = { mode, picked, childType, title, place, removeMoved };
        const before = { acceptance: source.acceptance ?? null, body: source.body ?? null };

        const calls = splitCalls({ ...source, parent }, lines, plan);
        const cut = calls.findIndex((call) => call.method === "edit");

        try {
            const { ids: made, undo } = await runBatch(client, {
                project: source.project,
                calls,
                label: (refs) => `Split "${source.title}" into ${refs.length} ${refs.length === 1 ? "item" : "items"}`,
                alsoUndo: removeMoved
                    ? async (replies) => {
                          const edited = Array.isArray(replies) ? recordOf(replies[cut]).data : undefined;

                          return restoreEdit(client, {
                              ref: source.id,
                              written: writtenValues(edited, { ...before, ...calls[cut]?.params }),
                              restore: before,
                              call: { project: source.project },
                          });
                      }
                    : undefined,
            });
            void client.invalidateQueries({ queryKey: workKeys.all });
            const first = made[0];
            madeNote(
                mode === "children"
                    ? `Made ${made.length} children of "${source.title}"`
                    : `Made "${title.trim()}" from ${picked.size} lines`,
                first === undefined
                    ? undefined
                    : () => openItem(mode === "children" ? source.id : first, source.project),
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
            title={`Split "${source.title}"`}
            description="Pick the lines that leave this item."
            data-e2e="work-power-split"
        >
            <ModalBody>
                <KeptLine
                    field={kept}
                    words="Not split yet: your title of the new part from"
                    discardTitle="Take the suggested title back"
                />
                {lines.length === 0 ? (
                    <p className="m-0 text-[0.8125rem] text-muted-foreground">
                        This item has no acceptance or text lines to split.{" "}
                        <button
                            type="button"
                            className="work-link"
                            onClick={() => openPower({ kind: "paste", project: source.project, parent: source.id })}
                        >
                            Add many children from a list
                        </button>{" "}
                        instead.
                    </p>
                ) : (
                    <fieldset className="m-0 flex max-h-64 flex-col gap-1 overflow-auto border-0 p-0">
                        <legend className="sr-only">Lines</legend>
                        {(["acceptance", "body"] as const).map((from) => {
                            const ofSource = lines.filter((line) => line.source === from);
                            return ofSource.length === 0 ? null : (
                                <div key={from} className="flex flex-col gap-1">
                                    <p className="m-0 text-xs text-muted-foreground">{SOURCE_LABEL[from]}</p>
                                    {ofSource.map((line) => (
                                        <Checkbox
                                            key={line.id}
                                            label={line.title}
                                            checked={picked.has(line.id)}
                                            onCheckedChange={(next) => toggle(line.id, next === true)}
                                        />
                                    ))}
                                </div>
                            );
                        })}
                    </fieldset>
                )}
                <ChoiceField
                    label="The picked lines become"
                    value={mode}
                    options={[
                        { value: "children", label: "One child each" },
                        { value: "one", label: "One new item" },
                    ]}
                    onChange={setMode}
                />
                {mode === "children" ? (
                    <LabelSelect
                        kind="type"
                        label="Type of each child"
                        value={childType}
                        values={TYPES_TO_MAKE}
                        onChange={setChildType}
                    />
                ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Input
                            label="Title of the new item"
                            value={title}
                            onChange={(event) => kept.set({ title: event.target.value })}
                        />
                        <ChoiceField
                            label="Place"
                            value={place}
                            options={[
                                { value: "sibling", label: "Beside it" },
                                { value: "child", label: "Under it" },
                            ]}
                            onChange={setPlace}
                        />
                    </div>
                )}
                <Checkbox
                    label="Take the picked lines out of this item"
                    checked={removeMoved}
                    onCheckedChange={(next) => setRemoveMoved(next === true)}
                />
                {failure !== undefined && <InlineError error={failure} className="m-0" />}
            </ModalBody>
            <ModalFooter
                hint={
                    <span className="text-xs text-muted-foreground">
                        {whyOff !== undefined
                            ? whyOff
                            : picked.size === 0
                              ? "No line picked; pick the lines that leave this item."
                              : mode === "children"
                                ? `${picked.size} ${picked.size === 1 ? "child" : "children"}`
                                : `1 item from ${picked.size} lines`}
                    </span>
                }
            >
                <Button variant="ghost" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button variant="primary" disabled={blocked} onClick={() => void split()}>
                    {busy ? "Splitting…" : "Split"}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
