/**
 * The projects of the sidebar (M2-19, M2-21): in the order you set, without the ones you hid, each with its count of
 * open items; and the count at the start of the tab title (M2-29).
 */
import type { WebSettings } from "@app/work/ui/lib/settings";
import type { OutlineResult } from "@genesiscz/utils/work/tree";

export interface ProjectCount {
    /** Items that are not done or dropped, spotted ones included. */
    open: number;
    /** Fixed by an agent, waiting for the owner's confirm. */
    waits: number;
}

/** The counts per project, read from the project nodes of an outline across projects. */
export function projectCounts(outline: OutlineResult): Map<string, ProjectCount> {
    const counts = new Map<string, ProjectCount>();

    for (const node of outline.nodes) {
        if (node.type === "project") {
            counts.set(node.project, { open: node.rollup.open, waits: node.rollup.states.fixed ?? 0 });
        }
    }

    return counts;
}

/**
 * The sidebar's projects: the ones named in `order` first, in that order, then the rest as the store lists them; a
 * hidden one stays out unless it is the open project.
 */
export function orderProjects(
    projects: readonly string[],
    sidebar: Pick<WebSettings["sidebar"], "order" | "hidden">,
    current?: string
): string[] {
    const known = new Set(projects);
    const first = sidebar.order.filter((name, at) => known.has(name) && sidebar.order.indexOf(name) === at);
    const rest = projects.filter((name) => !first.includes(name));
    const hidden = new Set(sidebar.hidden);
    return [...first, ...rest].filter((name) => !hidden.has(name) || name === current);
}

/** A project one step up or down in the order; the order then names every project. */
export function moveProject(projects: readonly string[], order: readonly string[], name: string, by: -1 | 1): string[] {
    const list = orderProjects(projects, { order: [...order], hidden: [] });
    const at = list.indexOf(name);
    const to = at + by;

    if (at < 0 || to < 0 || to >= list.length) {
        return list;
    }

    const next = [...list];
    next[at] = list[to] as string;
    next[to] = name;
    return next;
}

/** The count the tab title starts with: what waits for the owner, the open items, or none. */
export function titleCount(
    counts: ReadonlyMap<string, ProjectCount> | undefined,
    kind: WebSettings["tab"]["count"]
): number {
    if (counts === undefined || kind === "none") {
        return 0;
    }

    let total = 0;

    for (const count of counts.values()) {
        total += kind === "waits" ? count.waits : count.open;
    }

    return total;
}
