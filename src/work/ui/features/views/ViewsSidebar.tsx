/**
 * The sidebar's part of the views round (M2-18, M2-19): links to the search, the calendar, the workload and the
 * charts, the pinned items, projects and saved views, and the last places opened. `ViewsHost` keeps the recent list,
 * registers the pin and go-to commands for the command menu, and draws the peek; the shell mounts it once.
 */
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { registerCommands } from "@app/work/ui/lib/commands";
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { decodedSegment, parseWorkSearch } from "@app/work/ui/lib/search";
import type { SidebarNavGroup } from "@genesiscz/utils/ui/custom";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { CalendarDays, CalendarRange, ChartColumn, Cpu, Gauge, MessageCircleQuestion, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { PeekHost } from "./Peek";
import { isGone, type Pin, type Recent, useFavorites, useRecents } from "./pins";

const SHOWN_RECENTS = 6;

/** The sidebar group of the views: its links, then the pins and the recent places. */
export function viewsNavGroup(): SidebarNavGroup {
    return {
        label: "Views",
        theme: "neutral",
        items: [
            { title: "Search", url: "/search", icon: Search },
            { title: "Ask", url: "/ask", icon: MessageCircleQuestion },
            { title: "Calendar", url: "/calendar", icon: CalendarDays },
            { title: "Week", url: "/week", icon: CalendarRange },
            { title: "Workload", url: "/workload", icon: Gauge },
            { title: "Charts", url: "/charts", icon: ChartColumn },
            { title: "AI usage", url: "/ai", icon: Cpu },
        ],
        content: <PinsAndRecents />,
    };
}

export function placeOf(pathname: string, rawSearch: Record<string, unknown>): { item?: string; project?: string } {
    const page = /^\/item\/([^/]+)/.exec(pathname)?.[1];
    const project = /^\/p\/([^/]+)/.exec(pathname)?.[1];
    const item = page ?? parseWorkSearch(rawSearch).item;

    return {
        item: item === undefined ? undefined : decodedSegment(item),
        project: project === undefined ? undefined : decodedSegment(project),
    };
}

/** How long a place stays open before it joins the recent places. */
const RECORD_AFTER_MS = 1000;

/** Keeps the recent places, offers the pin and go-to commands, and draws the peek. Mount it once in the shell. */
export function ViewsHost() {
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const rawSearch = useRouterState({ select: (state) => state.location.search });
    const { item, project } = placeOf(pathname, rawSearch);
    const { record } = useRecents();
    const { isPinned, toggle } = useFavorites();
    // The open place joins the recent list only once it loaded: a mistyped ref or a removed project never does (W-09).
    const opened = useItem(item);
    const projects = useQuery(workQuery("projects", {}));
    const loaded =
        item !== undefined
            ? opened.data !== undefined
            : project !== undefined && projects.data?.includes(project) === true;
    const navigate = useNavigate();
    const views = useWebViews().views;
    const pinnedViews = views.filter((view) => isPinned("view", view.id)).map((view) => view.id);
    const itemPinned = item !== undefined && isPinned("item", item);
    const projectPinned = project !== undefined && isPinned("project", project);

    // A place counts as visited once it stayed open a moment: the write then comes after the open's own reads and
    // draws instead of among them (w_jx04jrby), and stepping through rows with J and K does not fill the list.
    useEffect(() => {
        if (!loaded) {
            return;
        }

        const timer = setTimeout(() => {
            if (item !== undefined) {
                record("item", item);
            } else if (project !== undefined) {
                record("project", project);
            }
        }, RECORD_AFTER_MS);
        return () => clearTimeout(timer);
    }, [item, project, loaded]);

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
                    id: "views.ask",
                    title: "Ask everything on this Mac",
                    group: "Go to",
                    run: () => void navigate({ to: "/ask" }),
                },
                {
                    id: "views.calendar",
                    title: "Calendar",
                    group: "Go to",
                    run: () => void navigate({ to: "/calendar" }),
                },
                {
                    id: "views.week",
                    title: "Plan your week",
                    group: "Go to",
                    run: () => void navigate({ to: "/week" }),
                },
                {
                    id: "views.workload",
                    title: "Workload",
                    group: "Go to",
                    run: () => void navigate({ to: "/workload" }),
                },
                { id: "views.charts", title: "Charts", group: "Go to", run: () => void navigate({ to: "/charts" }) },
                { id: "views.ai", title: "AI usage", group: "Go to", run: () => void navigate({ to: "/ai" }) },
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

    return (
        <>
            <RecentCommands />
            <PeekHost />
        </>
    );
}

const RECENT_ITEMS = 10;
const RECENT_PROJECTS = 5;

/** The last items and projects opened, as the "Recent" group of the command menu (M2-18); g r opens only them. */
function RecentCommands() {
    const navigate = useNavigate();
    const { recents } = useRecents();
    const projectNames = useQuery(workQuery("projects", {})).data;
    const items = recents.filter((recent) => recent.kind === "item").slice(0, RECENT_ITEMS);
    // A project the store no longer lists is no place to go (W-09).
    const projects = recents
        .filter((recent) => recent.kind === "project" && projectNames?.includes(recent.ref) !== false)
        .slice(0, RECENT_PROJECTS);
    // The sidebar reads the same items, so these reads come from its cache.
    const shown = useQueries({ queries: items.map((recent) => workQuery("show", { ref: recent.ref })) });
    // An item the store answers "not found" for is left out; the sidebar's row takes it out of the list.
    const live = items.flatMap((recent, at) => (isGone(shown[at]?.error) ? [] : [{ recent, read: shown[at] }]));
    const facts = live.map(({ read }) => `${read?.data?.item.title ?? ""}\u0000${read?.data?.item.project ?? ""}`);
    const key = [...live.map(({ recent }) => recent.ref), ...projects.map((recent) => recent.ref), ...facts].join(
        "\u0001"
    );

    // key holds every ref and title the commands name, so the list is registered again only when one changes.
    useEffect(
        () =>
            registerCommands([
                ...live.map(({ recent }, at) => {
                    const [title = "", project = ""] = (facts[at] ?? "").split("\u0000");
                    return {
                        id: `recent.item.${recent.ref}`,
                        title: title === "" ? recent.ref : `${recent.ref} ${title}`,
                        group: "Recent",
                        run: () => {
                            if (project === "") {
                                void navigate({ to: "/item/$ref", params: { ref: recent.ref } });
                                return;
                            }

                            void navigate({ to: "/p/$project", params: { project }, search: { item: recent.ref } });
                        },
                    };
                }),
                ...projects.map((recent) => ({
                    id: `recent.project.${recent.ref}`,
                    title: recent.ref,
                    group: "Recent",
                    run: () => void navigate({ to: "/p/$project", params: { project: recent.ref } }),
                })),
            ]),
        [key, navigate]
    );

    return null;
}

/** The recent places as a list, for the overview (M2-18). */
export function RecentPlaces({ limit = SHOWN_RECENTS }: { limit?: number }) {
    const { recents } = useRecents();
    const [all, setAll] = useState(false);
    const shown = all ? recents : recents.slice(0, limit);

    return shown.length === 0 ? (
        <p className="px-[var(--work-pad-x)] py-1 text-[0.8125rem] text-muted-foreground">
            Items and projects you open show here.
        </p>
    ) : (
        <div className="flex flex-col items-start">
            <ul
                className="m-0 grid w-full list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-x-4 px-[var(--work-pad-x)]"
                aria-label="Recent places"
                data-overview-recent
            >
                {shown.map((recent) => (
                    <li key={`${recent.kind}:${recent.ref}`} className="flex min-w-0 items-center">
                        <RecentRow recent={recent} />
                    </li>
                ))}
            </ul>
            <MoreToggle
                hidden={recents.length - limit}
                open={all}
                onToggle={setAll}
                className="mx-[var(--work-pad-x)]"
            />
        </div>
    );
}

/** "Show 4 more" under a list cut at its first rows, and "Show fewer" once it shows all of them. */
function MoreToggle({
    hidden,
    open,
    onToggle,
    className,
}: {
    hidden: number;
    open: boolean;
    onToggle: (open: boolean) => void;
    className?: string;
}) {
    if (hidden <= 0) {
        return null;
    }

    return (
        <button
            type="button"
            className={cn("work-link px-2 py-0.5 text-xs", className)}
            aria-expanded={open}
            onClick={() => onToggle(!open)}
        >
            {open ? "Show fewer" : `Show ${hidden} more`}
        </button>
    );
}

function PinsAndRecents() {
    const { pins, toggle } = useFavorites();
    const { recents } = useRecents();
    const [all, setAll] = useState(false);
    const pinned = new Set(pins.map((pin) => `${pin.kind}:${pin.ref}`));
    const unpinned = recents.filter((recent) => !pinned.has(`${recent.kind}:${recent.ref}`));
    const shownRecents = all ? unpinned : unpinned.slice(0, SHOWN_RECENTS);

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
                        <PinRow
                            key={`${pin.kind}:${pin.ref}`}
                            pin={pin}
                            onUnpin={() => void toggle(pin.kind, pin.ref)}
                        />
                    ))}
                </ul>
            )}
            {shownRecents.length > 0 && (
                <>
                    <p className="work-side-label">Recent</p>
                    <ul className="m-0 list-none p-0" aria-label="Recent">
                        {shownRecents.map((recent) => (
                            <li key={`${recent.kind}:${recent.ref}`} className="flex items-center">
                                <RecentRow recent={recent} />
                            </li>
                        ))}
                    </ul>
                    <MoreToggle
                        hidden={unpinned.length - SHOWN_RECENTS}
                        open={all}
                        onToggle={setAll}
                        className="self-start"
                    />
                </>
            )}
        </div>
    );
}

const LINK_CLASS = "work-row work-side-link min-w-0 flex-1 rounded-md border-0 text-[0.8125rem]";

/** Why a remembered place leads nowhere, as its tooltip says. */
const GONE_WHY = {
    item: "This item no longer exists: it was removed, or the address names an item of another store.",
    project: "No project of this name exists any more: its last item went to another project or was removed.",
    view: "This saved view was removed.",
} as const;

/** What a remembered place is called, and why it leads nowhere when it does not exist any more (W-09). */
function usePlace(place: Pin | Recent): { words: string; gone?: string } {
    const item = useItem(place.kind === "item" ? place.ref : undefined);
    const projects = useQuery({ ...workQuery("projects", {}), enabled: place.kind === "project" });
    const view = useWebViews().views.find((entry) => place.kind === "view" && entry.id === place.ref);

    if (place.kind === "item") {
        return isGone(item.error)
            ? { words: place.ref, gone: GONE_WHY.item }
            : { words: item.data?.item.title ?? place.ref };
    }

    if (place.kind === "project") {
        return projects.data !== undefined && !projects.data.includes(place.ref)
            ? { words: place.ref, gone: GONE_WHY.project }
            : { words: place.ref };
    }

    return view === undefined ? { words: "A removed view", gone: GONE_WHY.view } : { words: view.name };
}

/** A pinned place; one that stopped existing stays, struck through, with its unpin control in sight. */
function PinRow({ pin, onUnpin }: { pin: Pin; onUnpin: () => void }) {
    const place = usePlace(pin);

    return (
        <li className="group work-side-pin flex items-center">
            <PlaceLink place={pin} words={place.words} gone={place.gone} />
            <button
                type="button"
                className={cn(
                    "mr-1 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus:opacity-100 group-hover:opacity-100",
                    place.gone === undefined && "opacity-0"
                )}
                aria-label={`Unpin ${place.words}`}
                title={place.gone === undefined ? "Unpin it" : "Unpin it: it no longer exists"}
                onClick={onUnpin}
            >
                <X className="size-3" />
            </button>
        </li>
    );
}

/** A recent place; one that stopped existing leaves the list, in the one tab that saw it go (W-09). */
function RecentRow({ recent }: { recent: Recent }) {
    const place = usePlace(recent);
    const { forget } = useRecents();
    const gone = place.gone !== undefined;

    useEffect(() => {
        if (gone) {
            forget([recent]);
        }
    }, [gone, recent.kind, recent.ref]);

    return <PlaceLink place={recent} words={place.words} gone={place.gone} />;
}

function PlaceLink({ place, words, gone }: { place: Pin | Recent; words: string; gone: string | undefined }) {
    if (gone !== undefined) {
        return (
            <span className={cn(LINK_CLASS, "text-muted-foreground")} title={gone} data-place-gone="">
                <span className="work-row-title line-through">{words}</span>
            </span>
        );
    }

    if (place.kind === "project") {
        return (
            <Link to="/p/$project" params={{ project: place.ref }} className={LINK_CLASS}>
                <LabelIcon kind="project" value={place.ref} className="size-3.5" />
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
