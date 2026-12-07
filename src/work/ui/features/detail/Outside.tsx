/**
 * What points outside the store: commits, pull requests and files as links, and the pairings with outside trackers
 * with their state. A pairing that differs here and outside offers the store's resolve: keep this side or take theirs.
 */
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { useState } from "react";
import { pointerView } from "./model";
import { Hint, InlineError } from "./parts";

export function Pointers({ data }: { data: ShowResult }) {
    if (data.pointers.length === 0) {
        return <Hint>No pointers. A finish with commits, or a worker's pointer, adds one.</Hint>;
    }

    return (
        <ul className="flex flex-col" data-section="pointers">
            {data.pointers.map((pointer, index) => {
                const view = pointerView(pointer);
                return (
                    <li
                        key={`${pointer.kind}:${pointer.target}:${index}`}
                        className="work-row gap-2 px-0"
                        data-pointer={pointer.kind}
                    >
                        <span className="w-24 flex-none text-xs text-muted-foreground">{view.kind}</span>
                        {view.href !== undefined ? (
                            <a
                                className="work-row-title text-[var(--primary)] hover:underline"
                                href={view.href}
                                target="_blank"
                                rel="noreferrer"
                            >
                                {view.label}
                            </a>
                        ) : (
                            <span className="work-ref work-row-title" title={view.target}>
                                {view.label}
                            </span>
                        )}
                        {view.note !== undefined && (
                            <span className="min-w-0 truncate text-xs text-muted-foreground">{view.note}</span>
                        )}
                    </li>
                );
            })}
        </ul>
    );
}

const STATE_WORD: Record<string, string> = {
    "in-sync": "In sync",
    held: "Held",
    failed: "Failed",
    drift: "Differs",
};

export function Pairings({ data }: { data: ShowResult }) {
    const pairings = data.pairings ?? [];

    if (pairings.length === 0) {
        return (
            <Hint>
                Not paired with an outside tracker. <code className="font-mono">{toolCommand("work pair")}</code> pairs
                it.
            </Hint>
        );
    }

    return (
        <ul className="flex flex-col gap-1" data-section="pairings">
            {pairings.map((pairing) => (
                <li key={pairing.connector} className="flex flex-col gap-1 py-1" data-pairing={pairing.connector}>
                    <div className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                        <span>{pairing.displayName ?? pairing.connector}</span>
                        <span className="work-ref">{pairing.remoteKey}</span>
                        <span
                            className={
                                pairing.state === "in-sync"
                                    ? "work-tone-success"
                                    : pairing.state === "drift"
                                      ? "work-tone-warn"
                                      : "work-tone-danger"
                            }
                        >
                            {STATE_WORD[pairing.state] ?? pairing.state}
                            {pairing.driftDirection !== undefined &&
                                ` (changed ${pairing.driftDirection === "local" ? "here" : "outside"})`}
                        </span>
                        {!pairing.enabled && (
                            <span className="text-xs text-muted-foreground">The connector is off</span>
                        )}
                    </div>
                    {pairing.note !== undefined && <p className="text-xs text-muted-foreground">{pairing.note}</p>}
                    {pairing.state === "drift" && (
                        <Resolve itemRef={data.item.id} connector={pairing.displayName ?? pairing.connector} />
                    )}
                </li>
            ))}
        </ul>
    );
}

function Resolve({ itemRef, connector }: { itemRef: string; connector: string }) {
    const sync = useWorkWrite("sync");

    return (
        <div className="flex flex-col gap-1">
            <div className="flex gap-2">
                <ResolveButton
                    label="Keep this side"
                    question={`Write this item's facts to ${connector}?`}
                    busy={sync.isPending}
                    onConfirm={() => sync.mutateAsync({ params: { resolve: itemRef, take: "ours" } })}
                />
                <ResolveButton
                    label="Take theirs"
                    question={`Copy the facts of ${connector} over this item?`}
                    busy={sync.isPending}
                    onConfirm={() => sync.mutateAsync({ params: { resolve: itemRef, take: "theirs" } })}
                />
            </div>
            <InlineError error={sync.error} />
        </div>
    );
}

function ResolveButton({
    label,
    question,
    busy,
    onConfirm,
}: {
    label: string;
    question: string;
    busy: boolean;
    onConfirm: () => Promise<unknown>;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button size="sm" variant="secondary" aria-expanded={open}>
                    {label}
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-72 flex-col gap-2 p-3">
                <p className="text-[0.8125rem]">{question}</p>
                <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                        Cancel
                    </Button>
                    <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => {
                            onConfirm()
                                .then(() => setOpen(false))
                                .catch((error: unknown) =>
                                    console.debug("[work detail] the resolve was refused", error)
                                );
                        }}
                    >
                        {label}
                    </Button>
                </div>
            </PopoverContent>
        </Popover>
    );
}
