import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { workKeys, workQuery } from "@app/work/ui/lib/hooks";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { formatRelativeTime } from "@genesiscz/utils/format";
import { Progress } from "@genesiscz/utils/ui/arc/progress/progress";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import type { TriageGroup } from "@genesiscz/utils/work/read";
import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderKanban, Link2Off } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import {
    activityByProject,
    type EpicLine,
    epicLines,
    ITEM_LINE_FIELDS,
    type ItemLine,
    itemLines,
    type PairingIssue,
    type ProjectActivity,
    pairingIssues,
    TRIAGE_GROUP_FACE,
    TRIAGE_GROUPS,
    triageCounts,
} from "./overview-model";

/** How many lines of each kind a project shows; the rest is one click away in the workspace. */
const EPICS_SHOWN = 4;
const ACTIVE_SHOWN = 3;
const RECENT_SHOWN = 3;
const ISSUES_SHOWN = 3;
const LIST_PAGE = 5000;

/**
 * Every item, one short row each, page after page. `list` has no order by the last change, so the overview reads
 * the whole store once to find each project's active items and its last changes. The key starts with "work" and
 * the method, so the live link marks it stale with the rest.
 */
function everyItemQuery() {
    return queryOptions({
        queryKey: [...workKeys.of("list"), { fields: ITEM_LINE_FIELDS, every: true }] as const,
        queryFn: async (): Promise<ItemLine[]> => {
            const lines: ItemLine[] = [];
            let after: string | undefined;

            for (;;) {
                const page = unwrapWork(
                    "list",
                    await callWork("list", { fields: ITEM_LINE_FIELDS, limit: LIST_PAGE, ...(after ? { after } : {}) })
                );
                const pageLines = itemLines(page);
                lines.push(...pageLines);

                if (page.length < LIST_PAGE || pageLines.length === 0) {
                    return lines;
                }

                after = pageLines[pageLines.length - 1].ref;
            }
        },
    });
}

function triageQuery(project: string) {
    return workQuery("triage", { project }, { project });
}

const DAY_LABEL: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };

/** "now", "5m ago", "3h ago", "2d ago", then the day ("25 Nov"), so the column keeps one width. */
function age(iso: string | undefined): string {
    if (iso === undefined) {
        return "";
    }

    return formatRelativeTime(new Date(iso), {
        compact: true,
        maxDays: 7,
        fallbackFormat: (date) => date.toLocaleDateString("en-GB", DAY_LABEL),
    });
}

/** What needs the owner, per project: open epics, triage, active work, last changes and broken pairings. */
export function OverviewPage() {
    const projects = useQuery(workQuery("projects", {}));
    const items = useQuery(everyItemQuery());
    const activity = useMemo(() => (items.data ? activityByProject(items.data) : undefined), [items.data]);

    if (projects.isPending) {
        return <LoadingRows />;
    }

    if (projects.isError) {
        return <ErrorNote error={projects.error} />;
    }

    if (projects.data.length === 0) {
        return (
            <EmptyState
                className="py-12"
                glyph={<FolderKanban />}
                title="No work yet"
                hint={
                    <>
                        A project shows here once it holds an item. An agent adds one with{" "}
                        <code className="work-ref">tools work add "&lt;title&gt;"</code> or{" "}
                        <code className="work-ref">tools work spot "&lt;title&gt;"</code>.
                    </>
                }
            />
        );
    }

    return (
        <div className="flex flex-col" data-overview>
            <OverviewHead projects={projects.data} activity={activity} />
            {items.isError && <ErrorNote error={items.error} />}
            {projects.data.map((project) => (
                <ProjectBlock
                    key={project}
                    project={project}
                    activity={activity?.get(project)}
                    activityPending={items.isPending}
                />
            ))}
        </div>
    );
}

function OverviewHead({ projects, activity }: { projects: string[]; activity?: Map<string, ProjectActivity> }) {
    const triage = useQueries({
        queries: projects.map(triageQuery),
        combine: (results) => ({
            pending: results.some((result) => result.isPending),
            total: results.reduce((sum, result) => sum + (result.data?.length ?? 0), 0),
            projects: results.filter((result) => (result.data?.length ?? 0) > 0).length,
        }),
    });
    const active = activity === undefined ? undefined : [...activity.values()].reduce((n, a) => n + a.active.length, 0);

    return (
        <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
            <h1 className="text-base font-medium">What needs you</h1>
            <p className="text-[0.8125rem] text-muted-foreground" aria-live="polite">
                {triage.pending ? (
                    "Counting what waits for triage"
                ) : (
                    <>
                        <span className="work-count text-foreground">{triage.total}</span> to triage in{" "}
                        <span className="work-count text-foreground">{triage.projects}</span>{" "}
                        {triage.projects === 1 ? "project" : "projects"}
                    </>
                )}
                {active !== undefined && (
                    <>
                        {" "}
                        · <span className="work-count text-foreground">{active}</span> active
                    </>
                )}
            </p>
        </header>
    );
}

interface ProjectBlockProps {
    project: string;
    activity?: ProjectActivity;
    activityPending: boolean;
}

function ProjectBlock({ project, activity, activityPending }: ProjectBlockProps) {
    const triage = useQuery(triageQuery(project));
    const epics = useQuery(workQuery("outline", { project, type: ["epic"] }, { project }));
    const tree = useQuery(workQuery("tree", { project }, { project }));
    const epicRows = useMemo(() => (epics.data ? epicLines(epics.data) : []), [epics.data]);
    const issues = useMemo(() => pairingIssues(tree.data, triage.data), [tree.data, triage.data]);
    const counts = triage.data ? triageCounts(triage.data) : undefined;
    const triageTotal = triage.data?.length ?? 0;
    const active = activity?.active ?? [];
    const shownActive = new Set(active.slice(0, ACTIVE_SHOWN).map((line) => line.ref));
    const recent = recentLines(activity?.recent ?? [], shownActive, Date.now());
    const pending = triage.isPending || epics.isPending || tree.isPending || activityPending;
    const quiet = !pending && triageTotal === 0 && epicRows.length === 0 && active.length === 0 && issues.length === 0;
    const errors = [triage.error, epics.error, tree.error].filter((error) => error !== null);
    const hasActivity = active.length > 0 || recent.length > 0;

    return (
        <section className="border-b border-[var(--work-hairline)] py-1.5" data-project={project}>
            <div className="flex h-9 items-center gap-3 px-[var(--work-pad-x)] text-[0.8125rem]">
                <Link
                    to="/p/$project"
                    params={{ project }}
                    className="truncate font-medium hover:underline focus-visible:underline"
                >
                    {project}
                </Link>
                {counts !== undefined && <TriageCounts project={project} counts={counts} />}
                {active.length > 0 && (
                    <span className="text-muted-foreground">
                        <span className="work-count text-foreground">{active.length}</span> active
                    </span>
                )}
                {issues.length > 0 && (
                    <span className="work-tone-danger" data-pairing-issues={issues.length}>
                        <span className="work-count text-inherit">{issues.length}</span>{" "}
                        {issues.length === 1 ? "pairing needs" : "pairings need"} a look
                    </span>
                )}
                {quiet && <span className="text-muted-foreground">Nothing needs you</span>}
                <span className="work-count ml-auto" title={activity?.lastChange}>
                    {activity?.lastChange !== undefined ? `changed ${age(activity.lastChange)}` : ""}
                </span>
            </div>
            {errors.map((error) => (
                <p
                    key={String(error)}
                    className="px-[var(--work-pad-x)] py-1 text-[0.8125rem] work-tone-danger"
                    role="alert"
                >
                    {error instanceof Error ? error.message : String(error)}
                </p>
            ))}
            {pending && !quiet && <ProjectLoading />}
            {!pending && (epicRows.length > 0 || hasActivity) && (
                <div className={cn("grid gap-x-6", epicRows.length > 0 && hasActivity && "md:grid-cols-2")}>
                    {epicRows.length > 0 && (
                        <Column
                            label="Open epics"
                            more={moreLink(project, epicRows.length - EPICS_SHOWN, "epics", { type: ["epic"] })}
                        >
                            {epicRows.slice(0, EPICS_SHOWN).map((epic) => (
                                <EpicRow key={epic.ref} project={project} epic={epic} />
                            ))}
                        </Column>
                    )}
                    {hasActivity && (
                        <Column
                            label="Active and changed in the last 3 days"
                            more={moreLink(project, active.length - ACTIVE_SHOWN, "active", { state: ["active"] })}
                        >
                            {active.slice(0, ACTIVE_SHOWN).map((line) => (
                                <ItemRowLink key={line.ref} project={project} line={line} />
                            ))}
                            {recent.map((line) => (
                                <ItemRowLink key={line.ref} project={project} line={line} />
                            ))}
                        </Column>
                    )}
                </div>
            )}
            {issues.length > 0 && (
                <Column label="Pairings that need a look" more={null}>
                    {issues.slice(0, ISSUES_SHOWN).map((issue) => (
                        <IssueRow
                            key={`${issue.ref}${issue.connector}${issue.remoteKey}`}
                            project={project}
                            issue={issue}
                        />
                    ))}
                    {issues.length > ISSUES_SHOWN && (
                        <p className="work-row text-muted-foreground">
                            {issues.length - ISSUES_SHOWN} more: <code className="work-ref">tools work sync</code> lists
                            them
                        </p>
                    )}
                </Column>
            )}
        </section>
    );
}

const RECENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** The last changes worth a line: from the last three days, not already shown as active. Older ones only date the
    project's head line. */
function recentLines(recent: readonly ItemLine[], shown: ReadonlySet<string>, now: number): ItemLine[] {
    return recent
        .filter((line) => !shown.has(line.ref) && now - Date.parse(line.updated) < RECENT_WINDOW_MS)
        .slice(0, RECENT_SHOWN);
}

/** The rest of a column, as a workspace filtered to it. */
function moreLink(project: string, hidden: number, what: string, search: Partial<WorkSearch>): ReactNode {
    if (hidden <= 0) {
        return null;
    }

    return (
        <Link to="/p/$project" params={{ project }} search={search} className="work-link py-0">
            {hidden} more {what}
        </Link>
    );
}

function ProjectLoading() {
    return (
        <div className="px-[var(--work-pad-x)] py-1" aria-busy="true">
            <span className="text-[0.75rem] text-muted-foreground">Loading</span>
        </div>
    );
}

function TriageCounts({ project, counts }: { project: string; counts: Record<TriageGroup, number> }) {
    const groups = TRIAGE_GROUPS.filter((group) => counts[group] > 0);

    if (groups.length === 0) {
        return null;
    }

    return (
        <Link
            to="/p/$project/triage"
            params={{ project }}
            className="work-link flex items-center gap-2 py-0.5"
            aria-label={`Triage of ${project}`}
        >
            {groups.map((group) => (
                <span key={group} data-triage-group={group} className="whitespace-nowrap">
                    <span className={cn("work-count", toneClass(TRIAGE_GROUP_FACE[group].tone))}>{counts[group]}</span>{" "}
                    {TRIAGE_GROUP_FACE[group].label.toLowerCase()}
                </span>
            ))}
        </Link>
    );
}

function Column({ label, more, children }: { label: string; more: ReactNode; children: ReactNode }) {
    return (
        <div className="min-w-0">
            <div className="flex h-6 items-center justify-between px-[var(--work-pad-x)] text-[0.6875rem] text-muted-foreground">
                <span>{label}</span>
                {more}
            </div>
            <div className="work-rows">{children}</div>
        </div>
    );
}

function EpicRow({ project, epic }: { project: string; epic: EpicLine }) {
    const face = typeFace("epic");
    const Icon = face.icon;

    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ under: epic.ref }}
            className="work-row"
            style={{ paddingInlineStart: `calc(var(--work-pad-x) + ${epic.depth} * 1rem)` }}
            data-epic={epic.ref}
        >
            <Icon className={cn("size-3.5 flex-none", toneClass(face.tone))} />
            <span className="work-row-title">{epic.title}</span>
            {/* Arc's bar sizes itself to its box and prints its label above the track, so it gets a fixed box and
                no label; the count beside it says the same in words. */}
            <span className="w-16 flex-none" aria-hidden="true">
                <Progress value={epic.closed} max={Math.max(epic.total, 1)} />
            </span>
            <span
                className="work-count w-20 whitespace-nowrap text-end"
                title={`${epic.closed} of ${epic.total} closed`}
                data-epic-open={epic.open}
            >
                {epic.total === 0 ? "empty" : epic.open === 0 ? "all closed" : `${epic.open} open`}
            </span>
        </Link>
    );
}

function ItemRowLink({ project, line }: { project: string; line: ItemLine }) {
    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ item: line.ref }}
            className="work-row"
            data-item={line.ref}
        >
            <StateGlyph state={line.state} />
            <span className="work-row-title">{line.title}</span>
            {line.state === "active" && line.worker !== undefined && (
                <span className="work-count max-w-28 truncate">{line.worker}</span>
            )}
            <span className="work-count w-16 whitespace-nowrap text-end" title={line.updated}>
                {age(line.updated)}
            </span>
        </Link>
    );
}

function IssueRow({ project, issue }: { project: string; issue: PairingIssue }) {
    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ item: issue.ref }}
            className="work-row"
            title={issue.note}
        >
            <Link2Off
                className={cn("size-3.5 flex-none", issue.state === "failed" ? "work-tone-danger" : "work-tone-warn")}
            />
            <span className="work-row-title">{issue.title}</span>
            <span className="work-count max-w-40 truncate">
                {issue.connector} {issue.remoteKey}
            </span>
            <span
                className={cn(
                    "w-14 text-end text-[0.75rem]",
                    issue.state === "failed" ? "work-tone-danger" : "work-tone-warn"
                )}
            >
                {issue.state === "failed" ? "Failed" : "Drift"}
            </span>
        </Link>
    );
}
