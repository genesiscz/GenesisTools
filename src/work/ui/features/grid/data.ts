/**
 * The read behind the grid: the outline of one project, or of every project with one row per project above its
 * items (the page across projects, M2-1). One query either way, so the grid has one shape of data.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import { outlineParams, refineOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

/** The read of the page across projects: every project, or the ones the URL keeps, each under its project row. */
export function allOutlineParams(search: WorkSearch) {
    const { project: _one, ...rest } = outlineParams("", search);
    return search.projects !== undefined && search.projects.length > 0
        ? { ...rest, projects: search.projects }
        : { ...rest, all: true };
}

export function useGridOutline(project: string, search: WorkSearch, allProjects: boolean) {
    const { for: forWhom, dueFrom, dueTo } = search;
    const select = useCallback(
        (data: OutlineResult) => refineOutline(data, { for: forWhom, dueFrom, dueTo }),
        [forWhom, dueFrom, dueTo]
    );
    const query = allProjects
        ? workQuery("outline", allOutlineParams(search))
        : workQuery("outline", outlineParams(project, search), { project });

    return useQuery({ ...query, select, placeholderData: keepPreviousData });
}

/**
 * How many items the read leaves out because they are snoozed (w_5ijkz4x5), so the list can say so. The same read with
 * only the snoozed ones; nothing is read while the snoozed are shown anyway.
 */
export function useSnoozedHidden(project: string, search: WorkSearch, allProjects: boolean): number {
    const hidden = search.snoozed === undefined;
    const query = allProjects
        ? workQuery("outline", { ...allOutlineParams(search), snoozed: "only" })
        : workQuery("outline", { ...outlineParams(project, search), snoozed: "only" }, { project });
    const read = useQuery({
        ...query,
        select: (data: OutlineResult) => data.nodes.filter((node) => node.match && node.type !== "project").length,
        enabled: hidden,
    });

    return hidden ? (read.data ?? 0) : 0;
}

/** Every project the store knows, for the projects menu. */
export function useProjectNames() {
    return useQuery(workQuery("projects", {}));
}
