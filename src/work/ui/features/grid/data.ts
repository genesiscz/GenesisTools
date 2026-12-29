/**
 * The read behind the grid: the outline of one project, or of every project with one row per project above its
 * items (the page across projects, M2-1). One query either way, so the grid has one shape of data.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import { outlineParams, refineOutline } from "@app/work/ui/lib/outline";
import { parseWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

/** The filters the store does not apply (for, the due range, "not judged"), as one select over an outline read. */
function useBrowserFilters(search: WorkSearch): (data: OutlineResult) => OutlineResult {
    const { for: forWhom, dueFrom, dueTo } = search;
    // "Not judged" is no store severity, so a severity filter that holds it is applied here; joined, so a new array of
    // the same values keeps the select.
    const severities = search.severity?.includes("none") ? search.severity.join(",") : undefined;
    return useCallback(
        (data: OutlineResult) =>
            refineOutline(data, {
                for: forWhom,
                dueFrom,
                dueTo,
                severity: severities === undefined ? undefined : parseWorkSearch({ severity: severities }).severity,
            }),
        [forWhom, dueFrom, dueTo, severities]
    );
}

/** The read of the page across projects: every project, or the ones the URL keeps, each under its project row. */
export function allOutlineParams(search: WorkSearch) {
    const { project: _one, ...rest } = outlineParams("", search);
    return search.projects !== undefined && search.projects.length > 0
        ? { ...rest, projects: search.projects }
        : { ...rest, all: true };
}

/**
 * The outline a page reads: one project, or every project when `allProjects` (the page across projects names no
 * project, so its filter bar, quick views and keys pass `project === ""`). The grid, the filter bar and the quick
 * views read through it, so their counts are counted from the same rows.
 */
export function useGridOutline(project: string, search: WorkSearch, allProjects: boolean, enabled = true) {
    const select = useBrowserFilters(search);
    const query = allProjects
        ? workQuery("outline", allOutlineParams(search))
        : workQuery("outline", outlineParams(project, search), { project });

    return useQuery({ ...query, select, placeholderData: keepPreviousData, enabled });
}

/**
 * How many items the read leaves out because they are snoozed (w_5ijkz4x5), so the list can say so. The same read with
 * only the snoozed ones, through the same browser filters as the grid, so "Show them" shows as many as it says; nothing is
 * read while the snoozed are shown anyway. `cut` says that the read stopped at its limit, so the count is a lower bound.
 */
export function useSnoozedHidden(
    project: string,
    search: WorkSearch,
    allProjects: boolean
): { count: number; cut: boolean } {
    const hidden = search.snoozed === undefined;
    const refine = useBrowserFilters(search);
    const query = allProjects
        ? workQuery("outline", { ...allOutlineParams(search), snoozed: "only" })
        : workQuery("outline", { ...outlineParams(project, search), snoozed: "only" }, { project });
    const read = useQuery({
        ...query,
        select: (data: OutlineResult) => ({
            count: refine(data).nodes.filter((node) => node.match && node.type !== "project").length,
            cut: data.truncated,
        }),
        enabled: hidden,
    });

    return (hidden ? read.data : undefined) ?? { count: 0, cut: false };
}

/** Every project the store knows, for the projects menu. */
export function useProjectNames() {
    return useQuery(workQuery("projects", {}));
}
