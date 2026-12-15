/**
 * The blockers behind a "Blocked" badge (M3-4): a click on the badge, or a pointer resting on it when the peek's hover
 * is on, lists the items that block this one with their state. Each line opens its item.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { useItem } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { stateFace } from "@app/work/ui/lib/vocab";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { type ItemState, isOpenState } from "@genesiscz/utils/work/model/vocab";
import { Link } from "@tanstack/react-router";
import { cn } from "@ui/vitrinka/core/cn";
import { Ban } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

export interface BlockersPopoverProps {
    /** The blocked item. */
    itemRef: string;
    /** The badge's own face. */
    children: ReactNode;
    className: string;
    title: string;
}

export function BlockersPopover({ itemRef, children, className, title }: BlockersPopoverProps) {
    const [open, setOpen] = useState(false);
    const { settings } = useWorkSettings();
    const timer = useRef<number | undefined>(undefined);
    const cancel = (): void => window.clearTimeout(timer.current);

    useEffect(() => cancel, []);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className={cn(className, "hover:bg-[var(--work-wash)]")}
                    title={`${title}. Click to see which.`}
                    data-blocked-badge={itemRef}
                    onPointerEnter={() => {
                        if (settings.peek.hover) {
                            cancel();
                            timer.current = window.setTimeout(() => setOpen(true), settings.peek.delayMs);
                        }
                    }}
                    onPointerLeave={cancel}
                    onClick={(event) => event.stopPropagation()}
                >
                    {children}
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-2" onClick={(event) => event.stopPropagation()}>
                {open && <BlockerList itemRef={itemRef} />}
            </PopoverContent>
        </Popover>
    );
}

/** An MR, a PR or an ADO work item that blocks the item from outside (w_v164gb6b); an address opens in a new tab. */
function OutsideLine({ label, target }: { label: string; target: string }) {
    const face = (
        <>
            <Ban className="work-tone-danger size-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{label}</span>
            <span className="ms-auto shrink-0 text-xs text-muted-foreground">outside</span>
        </>
    );
    const line = "flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-[0.8125rem]";

    return /^https?:\/\//.test(target) ? (
        <a
            className={cn(line, "hover:bg-[var(--work-wash)]")}
            href={target}
            target="_blank"
            rel="noreferrer"
            title={`${target} (opens in a new tab)`}
            data-outside-blocker=""
        >
            {face}
        </a>
    ) : (
        <span className={line} title={target} data-outside-blocker="">
            {face}
        </span>
    );
}

function BlockerList({ itemRef }: { itemRef: string }) {
    const shown = useItem(itemRef);

    if (shown.isPending) {
        return <p className="px-1 py-0.5 text-xs text-muted-foreground">Reading the blockers…</p>;
    }

    // A read that fails again keeps the blockers it read last, under a line that says so (Y-01).
    if (shown.data === undefined) {
        return <ReadError what="The blockers" read={shown} className="px-1 py-0.5 text-xs" />;
    }

    const blockers = shown.data.refs.in.filter((ref) => ref.kind === "blocks").map((ref) => ref.from);
    const outside = shown.data.item.fields.blockers ?? [];
    return (
        <div className="flex flex-col gap-0.5" data-blockers={itemRef}>
            <p className="px-1 pb-1 text-xs text-muted-foreground">Blocked by</p>
            {shown.isError && <ReadError what="The blockers" read={shown} className="px-1 py-0.5 text-xs" />}
            {blockers.map((ref) => (
                <BlockerLine key={ref} blocker={ref} />
            ))}
            {outside.map((blocker) => (
                <OutsideLine key={blocker.id} label={blocker.label} target={blocker.target} />
            ))}
        </div>
    );
}

function BlockerLine({ blocker }: { blocker: string }) {
    const read = useItem(blocker);
    const state = read.data?.item.state as ItemState | undefined;
    const closed = state !== undefined && !isOpenState(state);

    return (
        <Link
            to="/item/$ref"
            params={{ ref: blocker }}
            className={cn(
                "flex items-center gap-2 rounded px-1 py-1 text-[0.8125rem] hover:bg-[var(--work-wash)]",
                closed && "text-muted-foreground"
            )}
            data-peek-ref={blocker}
        >
            {state !== undefined ? <StateGlyph state={state} /> : <span className="size-3.5" />}
            <span className="work-ref shrink-0">{blocker}</span>
            <span className="min-w-0 flex-1 truncate">{read.data?.item.title ?? ""}</span>
            {state !== undefined && (
                <span className="shrink-0 text-xs text-muted-foreground">{stateFace(state).label}</span>
            )}
        </Link>
    );
}
