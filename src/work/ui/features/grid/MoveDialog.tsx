/**
 * The move key's picker: find the new parent by its title or ref, or take the item to the top. The choice is one
 * `move` with the parent only, so the item keeps its rank among its new siblings.
 */
import type { GridItem } from "@app/work/ui/features/grid/rows";
import { typeFace } from "@app/work/ui/lib/vocab";
import {
    CommandDialog,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useMemo, useRef } from "react";

/** The value of the "no parent" choice: cmdk filters by value, and no ref looks like this. */
const TOP = "top level, no parent";

export interface MoveDialogProps {
    moving: GridItem | undefined;
    nodes: readonly OutlineNode[];
    onMove: (moving: GridItem, parent: string | null) => void;
    onClose: () => void;
}

export function MoveDialog({ moving, nodes, onMove, onClose }: MoveDialogProps) {
    // The element the dialog opened from (the row the M key acted on) gets the focus back when it closes (W2-49).
    const openedFrom = useRef<HTMLElement | null>(null);

    if (moving !== undefined && openedFrom.current === null && typeof document !== "undefined") {
        openedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    const choices = useMemo(() => {
        if (moving === undefined) {
            return [];
        }

        const seen = new Set<string>([moving.node.ref]);
        const below = `${moving.node.key}>`;
        return nodes.filter((node) => {
            if (seen.has(node.ref) || node.key.startsWith(below)) {
                return false;
            }

            seen.add(node.ref);
            return true;
        });
    }, [moving, nodes]);

    return (
        <CommandDialog
            open={moving !== undefined}
            onOpenChange={(open) => {
                if (!open) {
                    const back = openedFrom.current;
                    openedFrom.current = null;
                    onClose();
                    // After the dialog's own focus return, which goes to the page when no button opened it.
                    requestAnimationFrame(() => back?.focus({ preventScroll: true }));
                }
            }}
            title="Move to another parent"
            description="Find the new parent by its title or ref."
        >
            <CommandInput placeholder={moving === undefined ? "" : `Move "${moving.node.title}" under...`} />
            <CommandList>
                <CommandEmpty>No item in this view has these words.</CommandEmpty>
                {/* The parents first, so Enter right after M never takes the item out of its parent (W2-48). */}
                <CommandGroup>
                    {choices.map((node) => {
                        const Icon = typeFace(node.type).icon;
                        return (
                            <CommandItem
                                key={node.key}
                                value={`${node.title} ${node.ref}`}
                                onSelect={() => {
                                    if (moving !== undefined) {
                                        onMove(moving, node.ref);
                                    }
                                }}
                            >
                                <Icon className="size-3.5" />
                                <span className="truncate">{node.title}</span>
                                <span className="work-ref ml-auto">{node.ref}</span>
                            </CommandItem>
                        );
                    })}
                </CommandGroup>
                <CommandGroup>
                    <CommandItem
                        value={TOP}
                        onSelect={() => {
                            if (moving !== undefined) {
                                onMove(moving, null);
                            }
                        }}
                    >
                        Top level (no parent)
                    </CommandItem>
                </CommandGroup>
            </CommandList>
        </CommandDialog>
    );
}
