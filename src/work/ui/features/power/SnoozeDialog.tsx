/**
 * Snooze (w_5ijkz4x5): put an item away until a day. The store keeps a snooze as a wait on "me" with that day and a
 * date trigger that clears it then, so list and outline leave the item out until the day and it comes back by itself.
 * A second snooze moves the day; Unsnooze brings it back now. An item that waits for somebody else is not snoozed here,
 * because the snooze would replace that wait: the dialog says so and offers nothing to press.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { snoozeDay } from "@app/work/ui/features/detail/waits-model";
import { formatDate, parseDateInput } from "@app/work/ui/lib/dates";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useState } from "react";
import { reasonsOf } from "./run";

/** The days a snooze offers first, in the date field's words, so a preset and a typed day read the same way. */
const SNOOZE_PRESETS = [
    { label: "Tomorrow", words: "tomorrow" },
    { label: "Next Monday", words: "next mon" },
    { label: "In a week", words: "+1w" },
    { label: "In two weeks", words: "+2w" },
] as const;

const FIELD_CLASS =
    "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring";

export function SnoozeDialog({ itemRef, onClose }: { itemRef: string; onClose: () => void }) {
    const shown = useItem(itemRef);
    const snooze = useWorkWrite("snooze");
    const unsnooze = useWorkWrite("unsnooze");
    const [picked, setPicked] = useState<string>();
    // A typed day survives Escape, a click outside, Cancel and a reload; a snooze or an unsnooze clears it.
    const kept = useKeptFields(`snooze:${itemRef}`, { typed: "" });
    const typed = kept.values.typed;
    const [note, setNote] = useState<string>();
    const [failure, setFailure] = useState<string>();
    const busy = snooze.isPending || unsnooze.isPending;
    const close = (open: boolean): void => {
        if (!open && !busy) {
            onClose();
        }
    };

    if (shown.data === undefined) {
        return (
            <Modal
                open
                size="sm"
                onOpenChange={close}
                title="Snooze"
                description={shown.isError ? "The item is not readable." : "Reading the item…"}
                data-e2e="work-power-snooze"
            >
                <ModalFooter>
                    <Button variant="ghost" onClick={onClose}>
                        Close
                    </Button>
                </ModalFooter>
            </Modal>
        );
    }

    const item = shown.data.item;
    const wait = item.fields.waitingFor;
    const until = wait?.until;
    // A real wait on somebody: the store refuses a snooze over it (WAIT_EXISTS).
    const other = wait !== undefined && until === undefined ? wait.who : undefined;
    const typedDay = typed.trim().length > 0 ? parseDateInput(typed) : undefined;
    const day = picked ?? (typeof typedDay === "string" ? typedDay : undefined);
    const keptNote = note ?? (until !== undefined ? (wait?.note ?? "") : "");

    const run = async (write: () => Promise<unknown>): Promise<void> => {
        setFailure(undefined);

        try {
            await write();
            kept.clear();
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        }
    };
    const putAway = (): Promise<void> =>
        run(() =>
            snooze.mutateAsync({
                params: {
                    ref: item.id,
                    until: day ?? "",
                    ...(keptNote.trim().length > 0 ? { note: keptNote.trim() } : {}),
                },
                call: { project: item.project },
            })
        );

    return (
        <Modal
            open
            size="sm"
            onOpenChange={close}
            title={`Snooze "${item.title}"`}
            description={
                other !== undefined ? (
                    <>
                        It waits for <WorkerName who={other} />. A snooze would replace that wait, so stop the wait
                        first.
                    </>
                ) : until !== undefined ? (
                    `Snoozed until ${snoozeDay(until)}. Pick another day to move it, or bring it back now.`
                ) : (
                    "It leaves the list and the outline until that day, then comes back by itself."
                )
            }
            data-e2e="work-power-snooze"
        >
            {other === undefined && (
                <ModalBody>
                    <KeptLine field={kept} words="Not snoozed yet: the day you typed on" />
                    <div role="group" aria-label="Snooze until" className="grid grid-cols-2 gap-2">
                        {SNOOZE_PRESETS.map((preset) => {
                            const value = parseDateInput(preset.words);

                            if (typeof value !== "string") {
                                return null;
                            }

                            const on = picked === value;
                            return (
                                <button
                                    key={preset.label}
                                    type="button"
                                    aria-pressed={on}
                                    className={cn(
                                        "flex h-12 flex-col items-start justify-center rounded-md border px-3 text-start text-sm hover:bg-[var(--work-wash)] focus-visible:outline-2 focus-visible:outline-vk-accent",
                                        on
                                            ? "border-[var(--primary)] bg-[var(--work-wash)]"
                                            : "border-[var(--work-hairline)]"
                                    )}
                                    onClick={() => {
                                        setPicked(on ? undefined : value);
                                        kept.set({ typed: "" });
                                    }}
                                    data-snooze-preset={preset.words}
                                >
                                    <span className="font-medium">{preset.label}</span>
                                    <span className="text-xs text-muted-foreground">{formatDate(value, "day")}</span>
                                </button>
                            );
                        })}
                    </div>
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        Or another day
                        <input
                            className={FIELD_CLASS}
                            value={typed}
                            placeholder="fri, +3d, dec 20"
                            onChange={(changed) => {
                                kept.set({ typed: changed.currentTarget.value });
                                setPicked(undefined);
                            }}
                            onKeyDown={(pressed) => {
                                if (pressed.key === "Enter" && day !== undefined && !busy) {
                                    pressed.preventDefault();
                                    void putAway();
                                }
                            }}
                        />
                        {typed.trim().length > 0 && (
                            <span className={typeof typedDay === "string" ? undefined : toneClass("warn")}>
                                {typeof typedDay === "string" ? formatDate(typedDay, "day") : "Not a day"}
                            </span>
                        )}
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        Why it waits until then (optional)
                        <input
                            className={FIELD_CLASS}
                            value={keptNote}
                            placeholder="after the release"
                            onChange={(changed) => setNote(changed.currentTarget.value)}
                        />
                    </label>
                    {failure !== undefined && <InlineError error={failure} className="m-0" />}
                </ModalBody>
            )}
            <ModalFooter>
                {until !== undefined && (
                    <div className="me-auto">
                        <Button
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                                void run(() =>
                                    unsnooze.mutateAsync({ params: { ref: item.id }, call: { project: item.project } })
                                )
                            }
                        >
                            Unsnooze now
                        </Button>
                    </div>
                )}
                <Button variant="ghost" onClick={onClose} disabled={busy}>
                    {other === undefined ? "Cancel" : "Close"}
                </Button>
                {other === undefined && (
                    <Button variant="primary" disabled={busy || day === undefined} onClick={() => void putAway()}>
                        {day === undefined ? "Pick a day" : `Snooze until ${formatDate(day, "day")}`}
                    </Button>
                )}
            </ModalFooter>
        </Modal>
    );
}
