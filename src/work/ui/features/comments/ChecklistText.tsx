/**
 * A text with a task list ("- [ ] keyboard"): its boxes tick in place (M1-16, M3-31). A tick rewrites that one line
 * and saves it with the revision the text was read at, so a change made elsewhere since is refused, not lost.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { revConflictOf } from "@app/work/ui/features/detail/conflict";
import { type MouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { checklistOf, setTask } from "./checklist";
import { MentionMarkdown } from "./MentionMarkdown";

export function ChecklistText({
    md,
    className,
    onOpenItem,
    onSave,
}: {
    md: string;
    className?: string;
    /** Where an item the text names opens; its own page when absent. */
    onOpenItem?: (ref: string) => void;
    /** Saves the whole text with one box ticked or cleared; without it the boxes stay read-only. */
    onSave?: (next: string) => Promise<unknown>;
}) {
    const [pending, setPending] = useState<string | null>(null);
    const [error, setError] = useState<unknown>(null);
    const box = useRef<HTMLDivElement>(null);
    const shown = pending ?? md;
    const list = useMemo(() => checklistOf(shown), [shown]);

    // The item's own text came back (saved, or changed elsewhere): it is what shows again.
    useEffect(() => {
        setPending(null);
    }, [md]);

    useLayoutEffect(() => {
        const inputs = Array.from(box.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? []);
        // A box the text cannot name for sure (the markdown renders a different count) is never written.
        const usable = onSave !== undefined && inputs.length === list.total;

        inputs.forEach((input, index) => {
            input.disabled = !usable || pending !== null;
            input.dataset.task = String(index);
            input.setAttribute("aria-label", list.items[index]?.text ?? "Task");
            input.className = "mr-1.5 size-3.5 cursor-default align-[-0.125em] accent-[var(--primary)]";
            // A task line shows its box, not a bullet beside it.
            input.closest("li")?.classList.add("list-none", "-ml-4");
        });
    }, [list, onSave, pending]);

    const onClick = (event: MouseEvent<HTMLDivElement>): void => {
        const target = event.target;

        if (!(target instanceof HTMLInputElement) || target.type !== "checkbox" || onSave === undefined) {
            return;
        }

        // The text decides the tick, not the box: it shows once the new text is drawn.
        event.preventDefault();
        const index = Number(target.dataset.task);
        const task = list.items[index];
        const next = task === undefined ? null : setTask(shown, index, !task.done);

        if (next === null) {
            return;
        }

        setError(null);
        setPending(next);
        onSave(next).catch((failure: unknown) => {
            setPending(null);
            setError(
                revConflictOf(failure) !== null
                    ? new Error(
                          "This text changed elsewhere since it was read. It shows the newest text now; tick again."
                      )
                    : failure
            );
        });
    };

    return (
        <div
            ref={box}
            onClick={onClick}
            onKeyDown={undefined}
            data-checklist={list.total > 0 ? `${list.done}/${list.total}` : undefined}
        >
            <MentionMarkdown md={shown} className={className} onOpenItem={onOpenItem} />
            <InlineError error={error} typed={false} />
        </div>
    );
}
