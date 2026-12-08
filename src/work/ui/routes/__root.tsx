import { EpicTree } from "@app/work/ui/components/EpicTree";
import { CommandMenu } from "@app/work/ui/features/filters/CommandMenu";
import { workQuery } from "@app/work/ui/lib/hooks";
import { changedOnScreen, type LiveStatus, useLiveWork } from "@app/work/ui/lib/live";
import { parseWorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings, WORK_SETTINGS_DEFAULTS, WorkSettingsProvider } from "@app/work/ui/lib/settings";
import { useUndoKeys } from "@app/work/ui/lib/undo";
import appCss from "@app/work/ui/styles.css?url";
import { AppShell, AppSidebar, type SidebarNavGroup } from "@genesiscz/utils/ui/custom";
import { useDashboardTheme } from "@genesiscz/utils/ui/theme/dashboard-theme";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    createRootRoute,
    HeadContent,
    Link,
    Outlet,
    Scripts,
    useNavigate,
    useRouterState,
} from "@tanstack/react-router";
import { FolderKanban, LayoutDashboard, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { Toaster, toast } from "sonner";

export const Route = createRootRoute({
    notFoundComponent: () => <p className="work-note">No page at this address.</p>,
    head: () => ({
        meta: [
            { title: "Work · GenesisTools" },
            { charSet: "utf-8" },
            { name: "viewport", content: "width=device-width, initial-scale=1" },
            { name: "description", content: "Project manager over the work store: tree, list, board and timeline" },
        ],
        links: [{ rel: "stylesheet", href: appCss }],
    }),
    shellComponent: RootDocument,
    component: RootComponent,
    // The server sends the document shell only, and every route below inherits that. Each view reads its data in
    // the browser and the settings live in localStorage, so a page the server drew from the default settings never
    // matched the browser's first render (a hydration error for each stored setting that changes the layout).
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
    return (
        <WorkSettingsProvider>
            <WorkShell>
                <Outlet />
            </WorkShell>
        </WorkSettingsProvider>
    );
}

function projectUrl(project: string): string {
    return `/p/${encodeURIComponent(project)}`;
}

/** The project in the address, decoded; undefined on a page with no project. */
function projectOf(pathname: string): string | undefined {
    const segment = /^\/p\/([^/]+)/.exec(pathname)?.[1];

    if (segment === undefined) {
        return undefined;
    }

    try {
        return decodeURIComponent(segment);
    } catch (error) {
        console.debug("[work] a project segment that does not decode", error);
        return segment;
    }
}

function titleOf(pathname: string, project: string | undefined): string {
    if (project !== undefined) {
        return pathname.endsWith("/triage") ? `${project} · Triage` : project;
    }

    if (pathname.startsWith("/settings")) {
        return "Settings";
    }

    if (pathname.startsWith("/item/")) {
        return "Item";
    }

    return "Overview";
}

const LIVE_LABEL: Record<LiveStatus, string> = { connecting: "Connecting", live: "Live", offline: "Offline" };

function WorkShell({ children }: { children: ReactNode }) {
    const theme = useDashboardTheme("work");
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const project = projectOf(pathname);
    const projects = useQuery(workQuery("projects", {}));
    const client = useQueryClient();
    const { settings } = useWorkSettings(project);
    useUndoKeys();
    const live = useLiveWork({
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
    const navGroups: SidebarNavGroup[] = [
        { label: "", theme: "neutral", items: [{ title: "Overview", url: "/", icon: LayoutDashboard }] },
        // The epics of the open project sit above the list of projects, so they stay in view beside 20 projects.
        ...(project === undefined
            ? []
            : [
                  {
                      label: "",
                      theme: "neutral" as const,
                      items: [],
                      content: (
                          <EpicTree
                              project={project}
                              current={search.under}
                              onPick={(under) => {
                                  void navigate({
                                      to: "/p/$project",
                                      params: { project },
                                      search: { ...search, under },
                                  });
                              }}
                          />
                      ),
                  },
              ]),
        {
            label: "Projects",
            theme: "primary",
            items: (projects.data ?? []).map((name) => ({ title: name, url: projectUrl(name), icon: FolderKanban })),
        },
    ];

    return (
        <AppShell
            compact
            mainClassName="min-w-0 p-0"
            themeClass={theme.className || undefined}
            themeKey="work"
            title={titleOf(pathname, project)}
            statusLabel={LIVE_LABEL[live]}
            sidebar={
                <AppSidebar
                    brand={{ initial: "W", name: "Work", tagline: "Items, epics and handoffs", to: "/" }}
                    navGroups={navGroups}
                    activePath={project !== undefined ? projectUrl(project) : pathname}
                    LinkComponent={Link}
                    renderFooter={() => (
                        <Link to="/settings" className="work-row rounded-md border-0">
                            <Settings className="size-3.5 text-muted-foreground" />
                            <span className="work-row-title">Settings</span>
                        </Link>
                    )}
                />
            }
        >
            {children}
            <CommandMenu project={project} />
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
        </AppShell>
    );
}
