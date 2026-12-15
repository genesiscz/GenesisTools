/**
 * The blocks of one screen, in the order its setting names them: the overview, a project page's band and the search
 * page's start each place theirs through this grid. A block of long rows takes the whole width.
 */
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { BLOCK_WIDE, type BlockId } from "./ids";
import { BLOCKS } from "./registry";

export function BlockGrid({
    ids,
    project,
    limit,
    onOpenItem,
    className,
}: {
    ids: readonly BlockId[];
    project?: string;
    limit?: number;
    onOpenItem: (ref: string) => void;
    className?: string;
}) {
    return (
        <div
            className={cn("grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-x-8 gap-y-5", className)}
            data-block-grid
        >
            {ids.map((id) => {
                const Block = BLOCKS[id];
                return (
                    <div key={id} className={cn("min-w-0", BLOCK_WIDE.has(id) && "col-span-full")}>
                        <Block project={project} limit={limit} onOpenItem={onOpenItem} />
                    </div>
                );
            })}
        </div>
    );
}
