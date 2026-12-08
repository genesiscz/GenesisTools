/**
 * The sidebar's part of the views round (M2-18, M2-19): links to the search, the calendar, the workload and the
 * charts, the pinned items, projects and saved views, and the last places opened. `ViewsHost` keeps the recent list,
 * registers the pin and go-to commands for the command menu, and draws the peek; the shell mounts it once.
 */
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { registerCommands } from "@app/work/ui/lib/commands";
import { useItem } from "@app/work/ui/lib/hooks";
import { parseWorkSearch } from "@app/work/ui/lib/search";
import type { SidebarNavGroup } from "@genesiscz/utils/ui/custom";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { CalendarDays, ChartColumn, FolderKanban, Gauge, Search, X } from "lucide-react";
import { useEffect } from "react";
import { PeekHost } from "./Peek";
import { type Pin, type Recent, useFavorites, useRecents } from "./pins";

const SHOWN_RECENTS = 6;

/** The sidebar group of the views: its links, then the pins and the recent places. */
export function viewsNavGroup(): SidebarNavGroup {
    return {
        label: "Views",
        theme: "neutral",
        items: [
            { title: "Search", url: "/search", icon: Search },
            { title: "Calendar", url: "/calendar", icon: CalendarDays },
            { title: "Workload", url: "/workload", icon: Gauge },
            { title: "Charts", url: "/charts", icon: ChartColumn },
        ],
        content: <PinsAndRecents />,
    };
}

function placeOf(pathname: string, rawSearch: Record<string, unknown>): { item?: string; project?: string } {
    const page = /^\/item\/([^/]+)/.exec(pathname)?.[1];
    const project = /^\/p\/([^/]+)/.exec(pathname)?.[1];
    const item = page ?? parseWorkSearch(rawSearch).item;

    return {
        item: item === undefined ? undefined : decodeURIComponent(item),
        project: project === undefined ? undefined : decodeURIComponent(project),
    };
}

/** Keeps the recent places, offers the pin and go-to commands, and draws the peek. Mount it once in the shell. */
export function ViewsHost() {
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const rawSearch = useRouterState({ select: (state) => state.location.search });
    const { item, project } = placeOf(pathname, rawSearch);
    const { record } = useRecents();
    const { isPinned, toggle } = useFavorites();
    const navigate = useNavigate();
    const views = useWebViews().views;
    const pinnedViews = views.filter((view) => isPinned("view", view.id)).map((view) => view.id);
    const itemPinned = item !== undefined && isPinned("item", item);
    const projectPinned = project !== undefined && isPinned("project", project);

    useEffect(() => {
        if (item !== undefined) {
            record("item", item);
        } else if (project !== undefined) {
            record("project", project);
        }
    }, [item, project]);

    useEffect(
        () =>
            registerCommands([
                {
                    id: "views.search",
                    title: "Search every project",
                    group: "Go to",
                    run: () => void navigate({ to: "/search" }),
                },
                {
                    id: "views.calendar",
                    title: "Calendar",
                    group: "Go to",
                    run: () => void navigate({ to: "/calendar" }),
                },
                {
                    id: "views.workload",
                    title: "Workload",
                    group: "Go to",
                    run: () => void navigate({ to: "/workload" }),
                },
                { id: "views.charts", title: "Charts", group: "Go to", run: () => void navigate({ to: "/charts" }) },
                {
                    id: "views.pin-item",
                    title: itemPinned ? "Unpin the open item" : "Pin the open item to the sidebar",
                    group: "Item",
                    when: () => item !== undefined,
                    run: () => {
                        if (item !== undefined) {
                            void toggle("item", item);
                        }
                    },
                },
                {
                    id: "views.pin-project",
                    title: projectPinned ? "Unpin this project" : "Pin this project to the sidebar",
                    group: "View",
                    when: () => project !== undefined,
                    run: () => {
                        if (project !== undefined) {
                            void toggle("project", project);
                        }
                    },
                },
                ...views.map((view) => ({
                    id: `views.pin-view.${view.id}`,
                    title: pinnedViews.includes(view.id)
                        ? `Unpin the view "${view.name}"`
                        : `Pin the view "${view.name}" to the sidebar`,
                    group: "View",
                    run: () => void toggle("view", view.id),
                })),
            ]),
        [navigate, item, project, itemPinned, projectPinned, toggle, views, pinnedViews.join()]
    );

    return <PeekHost />;
}

function PinsAndRecents() {
    const { pins, toggle } = useFavorites();
    const { recents } = useRecents();
    const pinned = new Set(pins.map((pin) => `${pin.kind}:${pin.ref}`));
    const shownRecents = recents
        .filter((recent) => !pinned.has(`${recent.kind}:${recent.ref}`))
        .slice(0, SHOWN_RECENTS);

    return (
        <div className="flex flex-col" data-views-sidebar="">
            <p className="work-side-label">Pinned</p>
            {pins.length === 0 ? (
                <p className="px-2 pb-1 text-[0.75rem] text-muted-foreground">
                    Pin an item from its peek (Space on a row) or the command menu.
                </p>
            ) : (
                <ul className="m-0 list-none p-0" aria-label="Pinned">
                    {pins.map((pin) => (
                        <li key={`${pin.kind}:${pin.ref}`} className="group flex items-center">
                            <PlaceLink place={pin} />
                            <button
                                type="button"
                                className="mr-1 rounded-sm p-0.5 text-muted-foreground opacity-0 hover:text-foreground focus:opacity-100 group-hover:opacity-100"
                                aria-label={`Unpin ${pin.ref}`}
                                onClick={() => void toggle(pin.kind, pin.ref)}
                            >
                                <X className="size-3" />
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {shownRecents.length > 0 && (
                <>
                    <p className="work-side-label">Recent</p>
                    <ul className="m-0 list-none p-0" aria-label="Recent">
                        {shownRecents.map((recent) => (
                            <li key={`${recent.kind}:${recent.ref}`} className="flex items-center">
                                <PlaceLink place={recent} />
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </div>
    );
}

const LINK_CLASS = "work-row work-side-link min-w-0 flex-1 rounded-md border-0 text-[0.8125rem]";

function PlaceLink({ place }: { place: Pin | Recent }) {
    if (place.kind === "project") {
        return (
            <Link to="/p/$project" params={{ project: place.ref }} className={LINK_CLASS}>
                <FolderKanban className="size-3.5 flex-none text-muted-foreground" />
                <span className="work-row-title">{place.ref}</span>
            </Link>
        );
    }

    if (place.kind === "view") {
        return <ViewLink id={place.ref} />;
    }

    return <ItemLink itemRef={place.ref} />;
}

function ItemLink({ itemRef }: { itemRef: string }) {
    const shown = useItem(itemRef);
    const item = shown.data?.item;

    if (item === undefined) {
        return (
            <Link to="/item/$ref" params={{ ref: itemRef }} className={LINK_CLASS}>
                <span className="work-ref">{itemRef}</span>
            </Link>
        );
    }

    return (
        <Link
            to="/p/$project"
            params={{ project: item.project }}
            search={{ item: item.id }}
            className={LINK_CLASS}
            title={`${item.title} (${item.project})`}
            data-peek-ref={item.id}
        >
            <span className="work-row-title">{item.title}</span>
        </Link>
    );
}

function ViewLink({ id }: { id: string }) {
    const view = useWebViews().views.find((entry) => entry.id === id);

    if (view === undefined) {
        return <span className={`${LINK_CLASS} text-muted-foreground`}>A removed view</span>;
    }

    const search = Object.fromEntries(new URLSearchParams(view.search));

    return view.scope === "all" ? (
        <Link to="/all" search={search} className={LINK_CLASS}>
            <span className="work-row-title">{view.name}</span>
        </Link>
    ) : (
        <Link to="/p/$project" params={{ project: view.scope }} search={search} className={LINK_CLASS}>
            <span className="work-row-title">{view.name}</span>
        </Link>
    );
}
