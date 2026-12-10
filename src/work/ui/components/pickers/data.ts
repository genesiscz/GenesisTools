/**
 * What the pickers offer: tags from the tag registry (the `tags` method), people from the facets. A store without
 * the `tags` method yet answers from the facets, where every tag counts as ad hoc.
 */
import { callWork, callWorkLoose, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod/mini";

export interface TagOption {
    name: string;
    /** A saved tag shows in the default list; an ad hoc one only when you type. */
    saved: boolean;
    usages: number;
    color?: string;
}

const tagsReply = z.object({
    tags: z.array(
        z.object({
            name: z.string(),
            saved: z.catch(z.boolean(), false),
            usages: z.catch(z.number(), 0),
            color: z.nullish(z.string()),
        })
    ),
});

export function sameTag(a: string, b: string): boolean {
    return a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
}

/** The tag options for a typed text: saved ones first, then by usages. */
export async function readTagOptions(project: string | undefined, q: string): Promise<TagOption[]> {
    try {
        const reply = await callWorkLoose("tags", { ...(project ? { project } : {}), ...(q ? { q } : {}), limit: 50 });
        const tags = tagsReply.parse(unwrapWork("tags", reply)).tags;
        return tags.map((tag) => ({
            name: tag.name,
            saved: tag.saved,
            usages: tag.usages,
            color: tag.color ?? undefined,
        }));
    } catch (error) {
        if (!isMissingMethod(error)) {
            throw error;
        }
    }

    if (project === undefined) {
        return [];
    }

    const facets = unwrapWork("facets", await callWork("facets", { project }, { project }));
    const needle = q.toLowerCase();
    return facets.tags
        .filter((row) => needle === "" || row.tag.toLowerCase().includes(needle))
        .sort((a, b) => b.count - a.count)
        .map((row) => ({ name: row.tag, saved: false, usages: row.count }));
}

/** The query key starts with "work", so the live link marks it stale with every other read. */
export function useTagOptions(project: string | undefined, q: string) {
    return useQuery({
        queryKey: ["work", "tags", { project, q }],
        queryFn: () => readTagOptions(project, q),
        staleTime: 30_000,
    });
}

/** The people who worked on items of the project, most active first. */
export function usePeople(project: string | undefined) {
    return useQuery({
        queryKey: ["work", "facets", "people", { project }],
        enabled: project !== undefined,
        queryFn: async () => {
            const facets = unwrapWork("facets", await callWork("facets", { project: project ?? "" }, { project }));
            return [...facets.workers].sort((a, b) => b.count - a.count).map((row) => row.worker);
        },
        staleTime: 30_000,
    });
}
