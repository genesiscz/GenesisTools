/**
 * What the pickers offer: tags from the tag registry (the `tags` method), people from the facets, and the agent
 * sessions by name (the `sessions` method). A store without the `tags` method yet answers from the facets, where every
 * tag counts as ad hoc; one without `sessions` answers null, and the faces fall back to the store's labels.
 */
import { pickerNames } from "@app/work/ui/components/worker-face";
import { callWork, callWorkLoose, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import type { SessionRow } from "@genesiscz/utils/work/sessions";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod/mini";

export type { SessionRow };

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

/** The row Enter takes: the person whose name was typed in full, else the first suggestion. */
export function enterRow<R extends { value: string; face: { text: string } }>(
    rows: readonly R[],
    needle: string
): { row: R | undefined; exact: boolean } {
    const exact = rows.find((row) => row.value.toLowerCase() === needle || row.face.text.toLowerCase() === needle);
    return { row: exact ?? rows[0], exact: exact !== undefined };
}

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

/**
 * The people of a project for a picker: its workers, most active first, then the names its items are assigned to or
 * wait for, then the names only its comments mention (W-10), each once.
 */
export function usePickerPeople(project: string | undefined) {
    return useQuery({
        queryKey: ["work", "facets", "picker-people", { project }],
        enabled: project !== undefined,
        queryFn: async () => {
            const facets = unwrapWork("facets", await callWork("facets", { project: project ?? "" }, { project }));
            const workers = [...facets.workers].sort((a, b) => b.count - a.count).map((row) => row.worker);
            const names = pickerNames({
                workers,
                named: { ...facets.waiting, ...facets.assignees },
                ...(facets.mentioned !== undefined ? { mentioned: facets.mentioned } : {}),
            });
            return { workers, names };
        },
        staleTime: 30_000,
    });
}

/** The named sessions; null when the store's door is older than the `sessions` read. */
export async function readSessions(hours: number): Promise<SessionRow[] | null> {
    try {
        return unwrapWork("sessions", await callWork("sessions", { hours, limit: 500 })).sessions;
    } catch (error) {
        if (isMissingMethod(error)) {
            return null;
        }

        throw error;
    }
}

/**
 * The agent sessions by name, shared by every worker face, the person picker and the Workers page. The read asks each
 * recent session for a live place, so its key is not one of the "work" queries that every change refetches: it is fresh
 * for a minute and reads again on the next look after that.
 */
export function useSessions() {
    const { settings } = useWorkSettings();
    const hours = settings.people.sessionHours;
    return useQuery({
        queryKey: ["work-sessions", { hours }],
        queryFn: () => readSessions(hours),
        staleTime: 60_000,
    });
}
