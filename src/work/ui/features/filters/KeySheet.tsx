import { Kbd } from "@app/work/ui/arc-pro/kbd/kbd";
import { keySteps, keysByGroup } from "@app/work/ui/features/filters/filters";
import { WORK_KEYS } from "@app/work/ui/lib/keys";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@genesiscz/utils/ui/components/dialog";
import { Fragment } from "react";

/** The caps of one shortcut; a sequence reads "G then T". */
export function KeyCaps({ keys }: { keys: string }) {
    return (
        <span className="flex flex-none items-center gap-1">
            {keySteps(keys).map((step, index) => (
                <Fragment key={step}>
                    {index > 0 && <span className="text-muted-foreground text-xs">then</span>}
                    <Kbd keys={step} size="sm" />
                </Fragment>
            ))}
        </span>
    );
}

/** The key groups with what a press can reach: an action with no key is left out, and a second key joins its row. */
function sheetGroups() {
    return keysByGroup().map(({ group, rows }) => ({
        group,
        rows: rows.flatMap((row) => {
            const aliases = WORK_KEYS.flatMap((spec) =>
                "alias" in spec && spec.label === row.label ? [spec.alias] : []
            );
            const keys = [...row.keys, ...aliases].filter((value) => value !== "");
            return keys.length === 0 ? [] : [{ ...row, keys }];
        }),
    }));
}

interface KeySheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

/** Every shortcut of the key table. It prints the same table the keys run from, so the two cannot disagree. */
export function KeySheet({ open, onOpenChange }: KeySheetProps) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                className="gap-0 p-0 sm:max-w-md"
                data-e2e="work-key-sheet"
                // The sheet opens from a key or a click; the focus goes to the sheet itself, not to Close with a ring.
                onOpenAutoFocus={(event) => {
                    event.preventDefault();

                    if (event.currentTarget instanceof HTMLElement) {
                        event.currentTarget.focus();
                    }
                }}
                // Escape closes the sheet only; without the mark the bulk bar would also clear the selection.
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onOpenChange(false);
                }}
            >
                <DialogHeader className="border-border border-b px-4 py-3">
                    <DialogTitle>Keyboard shortcuts</DialogTitle>
                    <DialogDescription>
                        Escape and the command menu keys work in a text field too. The other keys work outside one, on
                        the row the cursor is on or on the open item.
                    </DialogDescription>
                </DialogHeader>
                <div className="max-h-[70vh] overflow-auto pb-2">
                    {sheetGroups().map(({ group, rows }) => (
                        <section key={group} aria-label={group}>
                            <h3 className="px-4 pt-3 pb-1 font-medium text-muted-foreground text-xs">{group}</h3>
                            {rows.map((row) => (
                                <div key={row.id} className="work-row" data-key={row.id}>
                                    <span className="work-row-title">{row.label}</span>
                                    <span className="flex flex-none items-center gap-2">
                                        {row.keys.map((keys, index) => (
                                            <Fragment key={keys}>
                                                {index > 0 && <span className="text-muted-foreground text-xs">or</span>}
                                                <KeyCaps keys={keys} />
                                            </Fragment>
                                        ))}
                                    </span>
                                </div>
                            ))}
                        </section>
                    ))}
                </div>
            </DialogContent>
        </Dialog>
    );
}
