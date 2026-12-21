/**
 * The references of several items in one request: a `batch` of `show` reads. The link graph and the timeline's
 * dependency arrows ask for many items at once, and one request per item would be up to hundreds of them.
 */
import type { Reply } from "@genesiscz/utils/output/reply";
import { z } from "zod/mini";

const link = z.object({ from: z.string(), kind: z.string(), to: z.string() });
const shown = z.object({ refs: z.object({ out: z.array(link), in: z.array(link) }) });

export type ItemLink = z.infer<typeof link>;

export function linkReadParams(refs: readonly string[]) {
    return { calls: refs.map((ref) => ({ method: "show", params: { ref, section: "refs" } })) };
}

/** Every reference the batch read, in and out; an item's read that is not the shape of `show` throws. */
export function linksOf(replies: readonly Reply<unknown>[]): ItemLink[] {
    return replies.flatMap((reply) => {
        if (!reply.ok) {
            return [];
        }

        const { refs } = shown.parse(reply.data);
        return [...refs.out, ...refs.in];
    });
}
