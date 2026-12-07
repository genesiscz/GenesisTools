import { Kbd } from "@app/work/ui/arc-pro/kbd/kbd";
import { keySteps, keysByGroup } from "@app/work/ui/features/filters/filters";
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
                // Escape closes the sheet only; without the mark the bulk bar would also clear the selection.
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onOpenChange(false);
                }}
            >
                <DialogHeader className="border-border border-b px-4 py-3">
                    <DialogTitle>Keyboard shortcuts</DialogTitle>
                    <DialogDescription>
                        Escape and the command menu keys work in a text field too. The other keys work outside one.
                    </DialogDescription>
                </DialogHeader>
                <div className="max-h-[70vh] overflow-auto pb-2">
                    {keysByGroup().map(({ group, keys }) => (
                        <section key={group} aria-label={group}>
                            <h3 className="px-4 pt-3 pb-1 font-medium text-muted-foreground text-xs">{group}</h3>
                            {keys.map((spec) => (
                                <div key={spec.id} className="work-row" data-key={spec.id}>
                                    <span className="work-row-title">{spec.label}</span>
                                    <KeyCaps keys={spec.keys} />
                                </div>
                            ))}
                        </section>
                    ))}
                </div>
            </DialogContent>
        </Dialog>
    );
}
