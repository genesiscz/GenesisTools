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
import { useMemo } from "react";

/** The value of the "no parent" choice: cmdk filters by value, and no ref looks like this. */
const TOP = "top level, no parent";

export interface MoveDialogProps {
    moving: GridItem | undefined;
    nodes: readonly OutlineNode[];
    onMove: (moving: GridItem, parent: string | null) => void;
    onClose: () => void;
}

export function MoveDialog({ moving, nodes, onMove, onClose }: MoveDialogProps) {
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
                    onClose();
                }
            }}
            title="Move to another parent"
            description="Find the new parent by its title or ref."
        >
            <CommandInput placeholder={moving === undefined ? "" : `Move "${moving.node.title}" under...`} />
            <CommandList>
                <CommandEmpty>No item in this view has these words.</CommandEmpty>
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
            </CommandList>
        </CommandDialog>
    );
}
