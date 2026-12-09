/** The colours of the tag registry, for every chip that draws a tag (M3-18): one read, shared by every chip. */
import { TagChip } from "@app/work/ui/components/pickers";
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useQuery } from "@tanstack/react-query";
import { tagKey } from "./tags-model";

const NO_COLORS: ReadonlyMap<string, string> = new Map();

function colorsOf(data: WorkResults["tags"]): ReadonlyMap<string, string> {
    const colors = new Map<string, string>();

    for (const row of data.tags) {
        // A tag of every project wins over a project's own row of the same name.
        if (row.color !== undefined && (row.scope === "" || !colors.has(tagKey(row.name)))) {
            colors.set(tagKey(row.name), row.color);
        }
    }

    return colors;
}

/** Tag key to colour; empty while the registry loads or when no tag has a colour. */
export function useTagColors(): ReadonlyMap<string, string> {
    const read = useQuery({ ...workQuery("tags", { all: true }), select: colorsOf, staleTime: 30_000 });
    return read.data ?? NO_COLORS;
}

/** The shared tag chip with the registry's colour. */
export function RegistryTagChip({ name, className }: { name: string; className?: string }) {
    const colors = useTagColors();
    return <TagChip name={name} color={colors.get(tagKey(name))} className={className} />;
}

/** Only the colour dot, for a face that draws its own tag label (the board card). */
export function TagDot({ name }: { name: string }) {
    const color = useTagColors().get(tagKey(name));
    return color === undefined ? null : (
        <span aria-hidden="true" className="mr-1 inline-block size-1.5 rounded-full" style={{ background: color }} />
    );
}
