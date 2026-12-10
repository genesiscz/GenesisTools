/**
 * The open handoffs in the sidebar (M1-24): a handoff made from the dashboard's selection shows at once, below the
 * views, and a click opens it. The open project's handoffs, or every project's on a page outside a project.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import type { SidebarNavGroup } from "@genesiscz/utils/ui/custom";
import { useQuery } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { useMemo } from "react";

/** How many handoffs the sidebar lists, the most recently changed first. */
export const SIDEBAR_HANDOFFS = 8;

const OPEN_STATES: ("open" | "active" | "reopened")[] = ["open", "active", "reopened"];

interface HandoffRow {
    ref: string;
    title: string;
    state: string;
}

/** A list row as a handoff line; a row the list shaped with other fields is skipped. */
function handoffRow(row: object): HandoffRow | null {
    const ref: unknown = Reflect.get(row, "ref");
    const title: unknown = Reflect.get(row, "title");
    const state: unknown = Reflect.get(row, "state");
    return typeof ref === "string" && typeof title === "string" && typeof state === "string"
        ? { ref, title, state }
        : null;
}

/** The sidebar group of these handoffs, or null when there is none. */
export function handoffsNavGroup(list: readonly object[] | undefined): SidebarNavGroup | null {
    const rows = (list ?? []).flatMap((row) => handoffRow(row) ?? []);

    if (rows.length === 0) {
        return null;
    }

    return {
        label: "Handoffs",
        theme: "neutral",
        items: rows.slice(0, SIDEBAR_HANDOFFS).map((row) => ({
            title: row.title,
            url: `/item/${encodeURIComponent(row.ref)}`,
            icon: Send,
            ...(row.state === "active" ? { accessoryLabel: "active" } : {}),
        })),
    };
}

export function useHandoffsNavGroup(project: string | undefined): SidebarNavGroup | null {
    const list = useQuery(
        workQuery("list", {
            ...(project !== undefined ? { project } : {}),
            type: ["handoff"],
            state: OPEN_STATES,
            order: "updated",
            limit: SIDEBAR_HANDOFFS,
        })
    );

    return useMemo(() => handoffsNavGroup(list.data), [list.data]);
}
