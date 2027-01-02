import { isPlainClick } from "@app/work/ui/components/ItemLink";
import { countIn, LIST_TABS, type ListTab, listTabOf, listTabPatch } from "@app/work/ui/features/filters/filters";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Link } from "@tanstack/react-router";

/**
 * The rows a tab would show, counted from the same read the list makes for that address, so the number is the number of
 * rows. A read cut at its limit says so with a "+".
 */
function TabCount({ project, search }: { project: string; search: WorkSearch }) {
    // The list reads the setting of every project (p.$project.index), so the count reads the same one.
    const { settings } = useWorkSettings();
    // The address leaves `closed` out where the setting decides it.
    const shown = search.closed === undefined && settings.showClosed ? { ...search, closed: true } : search;
    const read = useGridOutline(project, shown, project === "");
    const count = read.data === undefined ? undefined : countIn(read.data.nodes, {});

    if (count === undefined) {
        return null;
    }

    return (
        <span className="work-count">
            {count}
            {read.data?.truncated ? "+" : ""}
        </span>
    );
}

function Tab({
    project,
    search,
    tab,
    current,
    onApply,
}: {
    project: string;
    search: WorkSearch;
    tab: ListTab;
    current: boolean;
    onApply: (next: WorkSearch) => void;
}) {
    const next = listTabPatch(search, tab.id);

    return (
        // A real link, so Cmd-click opens the tab in a new browser tab and the address can be copied.
        <Link
            to="/p/$project"
            params={{ project }}
            search={next}
            className="work-tab"
            // The address of All is a part of every other one, and a link counts a part as the page it is on.
            activeOptions={{ exact: true }}
            aria-current={current ? "page" : undefined}
            onClick={(event) => {
                if (!isPlainClick(event)) {
                    return;
                }

                event.preventDefault();
                onApply(next);
            }}
        >
            {tab.name}
            {tab.counted && <TabCount project={project} search={next} />}
        </Link>
    );
}

/** All, Active, Monitoring, Snoozed and History above a project's list: each one a filter in the address. */
export function ListTabs({
    project,
    search,
    onApply,
}: {
    project: string;
    search: WorkSearch;
    onApply: (next: WorkSearch) => void;
}) {
    const current = listTabOf(search);

    return (
        <nav aria-label="Lists" className="work-tabs">
            {LIST_TABS.map((tab) => (
                <Tab
                    key={tab.id}
                    project={project}
                    search={search}
                    tab={tab}
                    current={tab.id === current}
                    onApply={onApply}
                />
            ))}
        </nav>
    );
}
