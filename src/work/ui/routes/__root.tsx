import { ConnectionMark } from "@app/work/ui/components/ConnectionMark";
import { EpicTree } from "@app/work/ui/components/EpicTree";
import { ReadFailureScope } from "@app/work/ui/components/Failure";
import { LabelIcon, useLabelsDoc } from "@app/work/ui/components/LabelChip";
import { StatusBar } from "@app/work/ui/components/StatusBar";
import { NoticeBell } from "@app/work/ui/features/comments/NoticeBell";
import { CreateAction, CreateHost, NewItemButton } from "@app/work/ui/features/create";
import { CommandMenu } from "@app/work/ui/features/filters/CommandMenu";
import { JoinFrame, JoinScreen } from "@app/work/ui/features/join/JoinScreen";
import { orderProjects, projectCounts, titleCount } from "@app/work/ui/features/overview/sidebar-projects";
import {
    AccountButton,
    gateView,
    mineQuery,
    personJoined,
    SignedInProvider,
} from "@app/work/ui/features/people/AccountSettings";
import { useHandoffsNavGroup } from "@app/work/ui/features/power/handoffs-nav";
import { ViewsHost, viewsNavGroup } from "@app/work/ui/features/views/ViewsSidebar";
import { connect, WORK_CLIENT_MODE, WORK_LOOPBACK_MODE } from "@app/work/ui/lib/connection";
import { CONNECTION_KEY, useItem, workQuery } from "@app/work/ui/lib/hooks";
import { WORK_KEYS } from "@app/work/ui/lib/keys";
import { setKnownProjects } from "@app/work/ui/lib/labels";
import { useForgetListOrder } from "@app/work/ui/lib/list-order";
import { changedOnScreen, useLiveWork } from "@app/work/ui/lib/live";
import { decodedSegment, parseWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings, WORK_SETTINGS_DEFAULTS, WorkSettingsProvider } from "@app/work/ui/lib/settings";
import { useUndoKeys } from "@app/work/ui/lib/undo";
import appCss from "@app/work/ui/styles.css?url";
import { SafeJSON } from "@genesiscz/utils/json";
import { AppShell, AppSidebar, type SidebarLinkComponent, type SidebarNavGroup } from "@genesiscz/utils/ui/custom";
import type { DashboardThemeName } from "@genesiscz/utils/ui/dashboards";
import { DASHBOARD_THEMES, useDashboardTheme } from "@genesiscz/utils/ui/theme/dashboard-theme";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    ClientOnly,
    createRootRoute,
    HeadContent,
    Link,
    Outlet,
    Scripts,
    useNavigate,
    useRouterState,
} from "@tanstack/react-router";
import { useSidebar } from "@ui/components/sidebar";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from "@ui/vitrinka/atoms/dropdown-menu";
import {
    Bot,
    History,
    Hourglass,
    Layers3,
    LayoutDashboard,
    Palette,
    Settings,
    Tags as TagsIcon,
    UserRound,
} from "lucide-react";
import { type ComponentType, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";

/** One icon per project, kept across renders: the project's label look, as the pinned and recent places draw it. */
const PROJECT_ICONS = new Map<string, ComponentType<{ className?: string }>>();

function projectIcon(name: string): ComponentType<{ className?: string }> {
    const known = PROJECT_ICONS.get(name);

    if (known !== undefined) {
        return known;
    }

    const icon = ({ className }: { className?: string }) => (
        <LabelIcon kind="project" value={name} className={className} />
    );
    PROJECT_ICONS.set(name, icon);
    return icon;
}

export const Route = createRootRoute({
    notFoundComponent: () => (
        <div className="work-note">
            <h1 className="text-base font-medium text-foreground">No page at this address</h1>
            <Link to="/" className="work-link self-start px-0">
                Go to the overview
            </Link>
        </div>
    ),
    head: () => ({
        meta: [
            { title: "Work" },
            { charSet: "utf-8" },
            { name: "viewport", content: "width=device-width, initial-scale=1" },
            { name: "description", content: "Project manager over the work store: tree, list, board and timeline" },
        ],
        links: [
            { rel: "stylesheet", href: appCss },
            { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
        ],
    }),
    shellComponent: RootDocument,
    component: RootComponent,
    // The server sends the document shell only, and every route below inherits that. Each view reads its data in
    // the browser and the settings live in the browser and the store, so a page the server drew from the default
    // settings never matched the browser's first render (a hydration error for each setting that changes the layout).
    ssr: false,
});

function RootDocument({ children }: { children: ReactNode }) {
    const { documentClassName } = useDashboardTheme("work");

    return (
        <html
            lang="en"
            className={documentClassName}
            data-look={WORK_SETTINGS_DEFAULTS.look}
            data-density={WORK_SETTINGS_DEFAULTS.density}
            suppressHydrationWarning
        >
            <head>
                <HeadContent />
            </head>
            <body>
                {children}
                <Scripts />
            </body>
        </html>
    );
}

function RootComponent() {
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    // A page other than an item forgets the list order; the item page keeps the order of the list it came from.
    useForgetListOrder(pathname.startsWith("/item/") ? undefined : pathname);
    const shell = (
        <WorkSettingsProvider project={projectOf(pathname)}>
            <WorkShell>
                <ReadFailureScope>
                    <Outlet />
                </ReadFailureScope>
            </WorkShell>
        </WorkSettingsProvider>
    );

    // The build of this Mac's page draws its document once, with no browser and so with the default settings: it leaves
    // the shell out, as `ssr: false` does on the dev server.
    if (import.meta.env.MODE === WORK_LOOPBACK_MODE) {
        return <ClientOnly>{shell}</ClientOnly>;
    }

    // The dashboard of this Mac is always the loopback entry: no join screen, and no read before the shell (P15).
    return import.meta.env.MODE === WORK_CLIENT_MODE ? <SignInGate>{shell}</SignInGate> : shell;
}

/** The server of this tab and its entry; it changes only with a new page. */
const CONNECTION_QUERY = {
    queryKey: CONNECTION_KEY,
    queryFn: connect,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
};

/**
 * The client build in front of a store: a store with people shows the join screen until this browser is signed in.
 * A loopback entry, or a server that cannot be reached, draws the shell as before; the shell says it is offline.
 */
function SignInGate({ children }: { children: ReactNode }) {
    const client = useQueryClient();
    const connection = useQuery(CONNECTION_QUERY);
    const people = connection.data?.entry === "people";
    const mine = useQuery({ ...mineQuery(), enabled: people });
    const [joined, setJoined] = useState(false);
    const view = gateView({ connection, mine, joined });

    if (view === "connecting") {
        return <JoinFrame title="Connecting to the work store" />;
    }

    if (view === "join" && connection.data !== undefined) {
        return (
            <JoinScreen
                connection={connection.data}
                onJoined={() => {
                    setJoined(true);
                    void personJoined(client);
                }}
            />
        );
    }

    if (view === "unread") {
        return (
            <JoinFrame title="Signed in" lead="Your profile could not be read from the server.">
                <Button disabled={mine.isFetching} onClick={() => void mine.refetch()}>
                    Try again
                </Button>
            </JoinFrame>
        );
    }

    // Always the same element around the shell, so a person read later does not mount it anew.
    const signedIn =
        connection.data !== undefined && mine.data ? { connection: connection.data, mine: mine.data } : null;

    return <SignedInProvider value={signedIn}>{children}</SignedInProvider>;
}

function projectUrl(project: string): string {
    return `/p/${encodeURIComponent(project)}`;
}

/** The project in the address, decoded; undefined on a page with no project. */
function projectOf(pathname: string): string | undefined {
    const segment = /^\/p\/([^/]+)/.exec(pathname)?.[1];

    return segment === undefined ? undefined : decodedSegment(segment);
}

/** The ref of the item on screen: its own page, or the detail beside a view. */
function itemOf(pathname: string, search: WorkSearch): string | undefined {
    const page = /^\/item\/([^/]+)/.exec(pathname)?.[1];
    return page !== undefined ? decodedSegment(page) : search.item;
}

const VIEW_LABEL: Record<string, string> = { tree: "Tree", list: "List", board: "Board", timeline: "Timeline" };

/** The pages of the views round (P16). */
const VIEW_PLACES: Record<string, string | undefined> = {
    "/search": "Search",
    "/ask": "Ask",
    "/calendar": "Calendar",
    "/week": "Week",
    "/waits": "Waits",
    "/workload": "Workload",
    "/charts": "Charts",
    "/ai": "AI usage",
};

/** The words of the top bar: the place, never a second heading (each page has its own h1). */
function placeOf(pathname: string, project: string | undefined): string {
    if (project !== undefined) {
        return pathname.endsWith("/triage") ? `${project} · Triage` : project;
    }

    if (pathname.startsWith("/settings")) {
        return "Settings";
    }

    if (pathname.startsWith("/item/")) {
        return "Item";
    }

    const view = VIEW_PLACES[pathname];

    if (view !== undefined) {
        return view;
    }

    if (pathname === "/tags") {
        return "Tags";
    }

    if (pathname === "/all") {
        return "All projects";
    }

    if (pathname === "/me") {
        return "My work";
    }

    if (pathname === "/activity") {
        return "Activity";
    }

    if (pathname === "/workers") {
        return "Workers";
    }

    return "Overview";
}

/**
 * The tab's title, most specific first, so four open tabs read apart: "Fix login · atlas-web · Work",
 * "atlas-web · Board · Work", "Settings · Work".
 */
function documentTitle(parts: { place: string; project?: string; view?: string; item?: string; missing: boolean }) {
    if (parts.missing && parts.project !== undefined) {
        return `No project ${parts.project} · Work`;
    }

    if (parts.item !== undefined) {
        return [parts.item, parts.project, "Work"].filter(Boolean).join(" · ");
    }

    if (parts.project !== undefined && parts.view !== undefined && !parts.place.endsWith("Triage")) {
        return `${parts.project} · ${parts.view} · Work`;
    }

    return `${parts.place} · Work`;
}

/** The last place (view, filter, sort, epic) of each project in this browser, so its sidebar link returns there. */
const LAST_PLACE_KEY = "gt-work-last-place";

function readLastPlaces(): Record<string, Record<string, unknown>> {
    if (typeof localStorage === "undefined") {
        return {};
    }

    try {
        const raw: unknown = SafeJSON.parse(localStorage.getItem(LAST_PLACE_KEY) ?? "{}");
        return typeof raw === "object" && raw !== null ? Object.fromEntries(Object.entries(raw)) : {};
    } catch (error) {
        console.debug("[work] unreadable last places", error);
        return {};
    }
}

function keepLastPlace(project: string, search: Record<string, unknown>): void {
    // The open item is not a place: coming back to a project opens its view, never an old detail.
    const { item: _item, ...place } = search;
    const places = readLastPlaces();
    places[project] = place;

    try {
        localStorage.setItem(LAST_PLACE_KEY, SafeJSON.stringify(places));
    } catch (error) {
        console.debug("[work] the last place was not kept", error);
    }
}

/**
 * The sidebar's links. A project link goes back to that project's last place; the link of the project on screen
 * goes to its plain view, which is the reset.
 */
function sidebarLink(current: string | undefined): SidebarLinkComponent {
    return function WorkSidebarLink({ to, className, children }) {
        const project = projectOf(to);
        const place = project !== undefined && project !== current ? readLastPlaces()[project] : undefined;

        return (
            <Link to={to} search={place} className={className}>
                {children}
            </Link>
        );
    };
}

const THEME_LABEL: Record<DashboardThemeName, string> = {
    native: "Native",
    cyberpunk: "Cyberpunk",
    "gold-bento": "Gold bento",
};

/** The look of the dashboard: the current one by name, and all three, with the names the Settings page uses. */
function ThemeMenu() {
    const { theme, setTheme } = useDashboardTheme("work");

    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                aria-label={`Look: ${THEME_LABEL[theme]}`}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background/40 px-2.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >
                <Palette aria-hidden="true" className="size-3.5" />
                <span className="hidden sm:inline">{THEME_LABEL[theme]}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40">
                <DropdownMenuRadioGroup
                    value={theme}
                    onValueChange={(value) => {
                        const picked = DASHBOARD_THEMES.find((name) => name === value);

                        if (picked !== undefined) {
                            setTheme(picked);
                        }
                    }}
                >
                    {DASHBOARD_THEMES.map((name) => (
                        <DropdownMenuRadioItem key={name} value={name}>
                            {THEME_LABEL[name]}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** Below 1000 px the sidebar folds to its icon rail, and opens again above it; a hand toggle in between stays. */
const NARROW = "(max-width: 999px)";
/** "[" folds the sidebar here: Cmd+B switches between the list and the board (`toggle-board` in WORK_KEYS). */
const SIDEBAR_SHORTCUT = { key: WORK_KEYS.find((spec) => spec.id === "toggle-sidebar")?.keys ?? "[", mod: false };

/**
 * The first stop of the keyboard, before the sidebar (W2-52): it moves the focus to the items of a view, or to the
 * page when it has no item list.
 */
function SkipLink() {
    const skip = (event: { preventDefault(): void; stopPropagation(): void }): void => {
        event.preventDefault();
        event.stopPropagation();
        const target = document.getElementById("work-items") ?? document.querySelector<HTMLElement>("main");

        if (target !== null) {
            if (!target.hasAttribute("tabindex")) {
                target.setAttribute("tabindex", "-1");
            }

            target.focus();
        }
    };

    return (
        <a
            href="#work-items"
            className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-background focus:px-3 focus:py-2"
            onClick={skip}
            // The page keys take Enter before the browser turns it into a click, so the link answers it itself.
            onKeyDown={(event) => {
                if (event.key === "Enter") {
                    skip(event);
                }
            }}
        >
            Skip to the items
        </a>
    );
}

function SidebarFold() {
    const { setOpen } = useSidebar();

    useEffect(() => {
        const query = window.matchMedia(NARROW);
        const apply = (): void => setOpen(!query.matches);

        if (query.matches) {
            apply();
        }

        query.addEventListener("change", apply);
        return () => query.removeEventListener("change", apply);
    }, [setOpen]);

    return null;
}

function UnknownProject({ project, projects }: { project: string; projects: readonly string[] }) {
    return (
        <div className="work-note">
            <h1 className="text-base font-medium text-foreground">No project named {project}</h1>
            <p>A project starts with its first item.</p>
            <div className="flex">
                <CreateAction label={`New item in ${project}`} prefill={{ project }} />
            </div>
            {projects.length > 0 && (
                <ul className="flex flex-wrap gap-x-3 gap-y-1">
                    {projects.map((name) => (
                        <li key={name}>
                            <Link to="/p/$project" params={{ project: name }} className="work-link px-0">
                                {name}
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/** The counts of every project: the sidebar reads them, and the tab's title, which a hidden tab still shows. */
const COUNTS_QUERY = workQuery("outline", { all: true, depth: 1 });
const TITLE_KEYS = [COUNTS_QUERY.queryKey] as const;

function WorkShell({ children }: { children: ReactNode }) {
    const theme = useDashboardTheme("work");
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const project = projectOf(pathname);
    const projects = useQuery(workQuery("projects", {}));
    const client = useQueryClient();

    const labelsDoc = useLabelsDoc();

    // Every project label takes its generated colour from its place among the store's projects, and leaves alone the
    // colours a type or a severity wears, generated or chosen by a person (Y-13, Z-03).
    useEffect(() => {
        setKnownProjects(projects.data ?? [], labelsDoc);
    }, [projects.data, labelsDoc]);
    const { settings } = useWorkSettings(project);
    useUndoKeys();
    const live = useLiveWork({
        hiddenKeys: settings.tab.count === "none" ? undefined : TITLE_KEYS,
        onRemoteChange: (change) => {
            const count = settings.toastOnRemoteChange ? changedOnScreen(client, change.items) : 0;

            if (count > 0) {
                // One id for every note, so a burst of changes updates the note instead of stacking notes.
                toast(count === 1 ? "1 item changed elsewhere" : `${count} items changed elsewhere`, {
                    id: "work-remote-change",
                    duration: 3000,
                });
            }
        },
    });
    const navigate = useNavigate();
    const rawSearch = useRouterState({ select: (state) => state.location.search });
    const search = parseWorkSearch(rawSearch);
    const missing = project !== undefined && projects.data !== undefined && !projects.data.includes(project);
    const onProjectView = project !== undefined && !missing && !pathname.endsWith("/triage");
    const itemRef = itemOf(pathname, search);
    const place = placeOf(pathname, project);
    const searchKey = SafeJSON.stringify(rawSearch);
    // The latest search, for a pick in the sidebar: the sidebar is not drawn again when only the open item changes.
    const searchNow = useRef(search);
    searchNow.current = search;

    useEffect(() => {
        if (onProjectView && project !== undefined) {
            keepLastPlace(project, Object.fromEntries(Object.entries(SafeJSON.parse(searchKey) ?? {})));
        }
    }, [onProjectView, project, searchKey]);

    // The project nodes of a shallow read across projects carry the counts of every project (M2-21, M2-29).
    const counts = useQuery({ ...COUNTS_QUERY, select: projectCounts });
    const waiting = useQuery({ ...workQuery("waits", {}), select: (people) => people.length }).data;
    const tabCount = titleCount(counts.data, settings.tab.count);
    const handoffs = useHandoffsNavGroup(missing ? undefined : project);
    const under = search.under;

    // Opening an item changes the address only: the sidebar, the header and the hosts below keep their elements, so
    // React draws the item and the grid's selection, not the whole shell again (w_sts1q8ph).
    const navGroups = useMemo(
        (): SidebarNavGroup[] => [
            {
                label: "",
                theme: "neutral",
                items: [
                    { title: "Overview", url: "/", icon: LayoutDashboard },
                    { title: "My work", url: "/me", icon: UserRound },
                    {
                        title: "Waits",
                        url: "/waits",
                        icon: Hourglass,
                        ...(waiting !== undefined && waiting > 0 ? { accessoryLabel: String(waiting) } : {}),
                    },
                    { title: "Activity", url: "/activity", icon: History },
                    { title: "Workers", url: "/workers", icon: Bot },
                ],
            },
            // The epics of the open project sit above the list of projects, so they stay in view beside 20 projects.
            ...(project === undefined || missing
                ? []
                : [
                      {
                          label: "",
                          theme: "neutral" as const,
                          items: [],
                          content: (
                              <EpicTree
                                  project={project}
                                  current={under}
                                  onPick={(next) => {
                                      // The open item belongs to the old scope: an epic pick closes it (W1-8).
                                      void navigate({
                                          to: "/p/$project",
                                          params: { project },
                                          search: { ...searchNow.current, under: next, item: undefined },
                                      });
                                  }}
                              />
                          ),
                      },
                  ]),
            // Search, calendar, workload and charts, then the pinned and the recent places (M2-18, M2-19).
            viewsNavGroup(),
            // The open handoffs, so one made from the selection shows at once (M1-24).
            ...(handoffs === null ? [] : [handoffs]),
            {
                label: "Projects",
                theme: "primary",
                // Every project in one grid comes first (M2-1).
                items: [
                    { title: "All projects", url: "/all", icon: Layers3 },
                    { title: "Tags", url: "/tags", icon: TagsIcon },
                    ...orderProjects(projects.data ?? [], settings.sidebar, project).map((name) => {
                        const open = settings.sidebar.counts ? counts.data?.get(name)?.open : undefined;
                        return {
                            title: name,
                            url: projectUrl(name),
                            icon: projectIcon(name),
                            ...(open !== undefined && open > 0 ? { accessoryLabel: String(open) } : {}),
                        };
                    }),
                ],
            },
        ],
        [project, missing, under, navigate, handoffs, projects.data, settings.sidebar, counts.data, waiting]
    );
    const onSettings = pathname.startsWith("/settings");
    const linkComponent = useMemo(() => sidebarLink(project), [project]);
    const activePath = project !== undefined ? projectUrl(project) : pathname;
    const sidebar = useMemo(
        () => (
            <>
                <SkipLink />
                <AppSidebar
                    brand={{ initial: "W", name: "Work", tagline: "Items, epics and handoffs", to: "/" }}
                    navGroups={navGroups}
                    activePath={activePath}
                    LinkComponent={linkComponent}
                    renderFooter={() => (
                        <Link
                            to="/settings"
                            className="work-row work-side-link rounded-md border-0"
                            aria-current={onSettings ? "page" : undefined}
                        >
                            <Settings className="size-3.5 text-muted-foreground" />
                            <span className="work-row-title">Settings</span>
                        </Link>
                    )}
                />
            </>
        ),
        [navGroups, activePath, linkComponent, onSettings]
    );
    const shownProject = missing ? undefined : project;
    const headerEnd = useMemo(
        () => (
            <div className="flex items-center gap-2">
                <NewItemButton project={shownProject} />
                <NoticeBell />
                <ThemeMenu />
                <AccountButton />
            </div>
        ),
        [shownProject]
    );
    const hosts = useMemo(
        () => (
            <>
                <CommandMenu project={project} />
                <ViewsHost />
                <Toaster
                    theme="dark"
                    position="bottom-right"
                    toastOptions={{
                        style: {
                            background: "var(--popover)",
                            color: "var(--popover-foreground)",
                            border: "1px solid var(--border)",
                        },
                    }}
                />
            </>
        ),
        [project]
    );

    return (
        <AppShell
            compact
            mainClassName="min-w-0 p-0"
            themeClass={theme.className || undefined}
            sidebarShortcut={settings.letterKeys ? SIDEBAR_SHORTCUT : null}
            titleTag="p"
            title={place}
            // The connection mark is in the status bar (D26); with the bar off it stays here.
            status={settings.statusBar === "off" ? <ConnectionMark status={live} /> : <span hidden />}
            scanLinesEffect={theme.theme === "cyberpunk"}
            glowVariant={theme.theme === "gold-bento" ? "rich" : "subtle"}
            headerEnd={headerEnd}
            sidebar={sidebar}
        >
            <SidebarFold />
            {(onProjectView || pathname === "/all" || pathname === "/tags") && <h1 className="sr-only">{place}</h1>}
            {missing && project !== undefined ? (
                <UnknownProject project={project} projects={projects.data ?? []} />
            ) : (
                children
            )}
            {hosts}
            <OpenItemParts
                project={project}
                createProject={shownProject}
                itemRef={itemRef}
                place={place}
                view={VIEW_LABEL[search.view ?? settings.defaultView]}
                missing={missing}
                tabCount={tabCount}
            />
            <StatusBar />
        </AppShell>
    );
}

/**
 * What reads the open item in the shell: the tab title and the create commands under it. Its own component, so the
 * item's read (loading, then loaded) draws only these and not the shell.
 */
function OpenItemParts(props: {
    project: string | undefined;
    createProject: string | undefined;
    itemRef: string | undefined;
    place: string;
    view: string | undefined;
    missing: boolean;
    tabCount: number;
}) {
    const { project, createProject, itemRef, place, view, missing, tabCount } = props;
    const item = useItem(itemRef);
    const itemTitle = itemRef === undefined ? undefined : item.data?.item.title;
    const itemProject = item.data?.item.project;

    useEffect(() => {
        const title = documentTitle({ place, project: project ?? itemProject, view, item: itemTitle, missing });
        document.title = tabCount > 0 ? `(${tabCount}) ${title}` : title;
    }, [place, project, itemProject, view, itemTitle, missing, tabCount]);

    return <CreateHost project={createProject} item={itemRef} itemTitle={itemTitle} />;
}
