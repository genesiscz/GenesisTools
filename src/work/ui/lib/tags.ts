import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { mapPool } from "@genesiscz/utils/async";

export type TagMode = "add" | "remove";

/** A large selection asks the door for this many items at a time. */
const TAG_READS = 6;

/** The tags a person typed, comma-separated, each one once. */
export function typedTags(typed: string): string[] {
    return [
        ...new Set(
            typed
                .split(",")
                .map((tag) => tag.trim())
                .filter((tag) => tag.length > 0)
        ),
    ];
}

/** The whole new tag list of an item after tags were added or removed; undefined when nothing changes. */
export function retag(tags: readonly string[], change: readonly string[], mode: TagMode): string[] | undefined {
    const next = mode === "add" ? [...new Set([...tags, ...change])] : tags.filter((tag) => !change.includes(tag));
    return next.length === tags.length ? undefined : next;
}

/**
 * The tags each item has now, read from the store. A cached outline is not asked: `edit` takes the whole list, so a
 * list that is one write old would take the tag of that write away again.
 */
export async function tagsOfRefs(refs: readonly string[], project: string): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();

    await mapPool({
        items: [...refs],
        jobs: TAG_READS,
        task: async (ref) => {
            const shown = unwrapWork("show", await callWork("show", { ref }, { project }));
            found.set(ref, shown.item.tags);
        },
    });

    return found;
}
