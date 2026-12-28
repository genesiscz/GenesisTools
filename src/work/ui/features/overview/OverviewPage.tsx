import { EventTime } from "@app/work/ui/components/EventTime";
import { failedReads, ReadError } from "@app/work/ui/components/Failure";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { PairingLink } from "@app/work/ui/components/PairingLink";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { BlockGrid } from "@app/work/ui/features/blocks";
import { WatchedBlock } from "@app/work/ui/features/comments/WatchedBlock";
import { CreateAction } from "@app/work/ui/features/create";
import { dayKey } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { toneClass } from "@app/work/ui/lib/vocab";
import { formatCount } from "@genesiscz/utils/format";
import { Progress } from "@genesiscz/utils/ui/arc/progress/progress";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/vitrinka/atoms/popover";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { ITEM_STATES, isOneOf } from "@genesiscz/utils/work/model/vocab";
import type { TriageGroup } from "@genesiscz/utils/work/read";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronDown, FolderKanban, Link2Off } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
    type AttentionLine,
    addDaysToKey,
    attentionCounts,
    attentionLines,
    DUE_SOON_DAYS,
    type ProjectStats,
    type ProjectStatsKey,
    projectStats,
    sortProjectStats,
} from "./needs-model";
import {
    activeByProject,
    type EpicLine,
    epicLines,
    ITEM_LINE_FIELDS,
    type ItemLine,
    itemLines,
    PAIRING_ISSUE_STATES,
    type PairingIssue,
    pairingIssues,
    TRIAGE_GROUP_FACE,
    TRIAGE_GROUPS,
    triageCounts,
} from "./overview-model";

/** How many lines of each kind a project shows; the rest is one click away in the workspace. */
const EPICS_SHOWN = 4;
const ACTIVE_SHOWN = 3;
const ISSUES_SHOWN = 3;
const ACTIVE_LIMIT = 2000;
const OUTLINE_LIMIT = 20000;
const NO_LINES: ItemLine[] = [];

/** Every active item, one short row each: the overview shows them per project and counts them in its head. */
function activeQuery() {
    return workQuery("list", { state: ["active"], fields: ITEM_LINE_FIELDS, limit: ACTIVE_LIMIT });
}

/** The failed and drifted pairings of every project, in one read. */
function brokenPairingsQuery() {
    return workQuery("list", { pairing: [...PAIRING_ISSUE_STATES], limit: ACTIVE_LIMIT });
}

/** Every open item of every project, every level: the attention list and the projects index read it. */
function openOutlineQuery() {
    return workQuery("outline", { all: true, depth: 32, limit: OUTLINE_LIMIT });
}

/** The last change of one project. */
function lastChangeQuery(project: string) {
    return workQuery("list", { project, order: "updated", limit: 1, fields: ITEM_LINE_FIELDS }, { project });
}

function triageQuery(project: string) {
    return workQuery("triage", { project }, { project });
}

/**
 * What needs the owner: the counts, then the blocks the setting names (by default what is late or blocked, what changed
 * since the last look, what waits for the owner, what was opened last), what the owner watches, the projects with
 * their numbers, then per project its triage, open epics, active work and broken pairings.
 */
export function OverviewPage() {
    const projects = useQuery(workQuery("projects", {}));
    const { settings } = useWorkSettings();
    const navigate = useNavigate();
    const items = useQuery(activeQuery());
    const broken = useQuery(brokenPairingsQuery());
    const outline = useQuery(openOutlineQuery());
    const active = useMemo(() => (items.data ? activeByProject(itemLines(items.data)) : undefined), [items.data]);
    const issues = useMemo(() => pairingIssues(broken.data), [broken.data]);
    const today = dayKey(new Date());
    const attention = useMemo(
        () => (outline.data ? attentionLines(outline.data.nodes, today) : undefined),
        [outline.data, today]
    );
    const stats = useMemo(
        () => (outline.data && projects.data ? projectStats(outline.data.nodes, projects.data, today) : undefined),
        [outline.data, projects.data, today]
    );

    if (projects.isPending) {
        return <LoadingRows />;
    }

    if (projects.isError && projects.data === undefined) {
        return <ReadError error={projects.error} onRetry={() => void projects.refetch()} />;
    }

    if (projects.data.length === 0) {
        return (
            <EmptyState
                className="py-12"
                glyph={<FolderKanban />}
                title="No work yet"
                hint="A project shows here once it holds an item. Name the project in the first item."
                action={<CreateAction label="New item" prefill={{}} />}
                secondary={<CreateAction label="New epic" prefill={{ type: "epic" }} />}
            />
        );
    }

    // One line for the page's own reads (Z-01): which of the three failed is no help to a person; from when is.
    const pageRead = failedReads([items, broken, outline]);

    return (
        <div className="flex flex-col" data-overview>
            <OverviewHead projects={projects.data} active={active} attention={attention} today={today} />
            {pageRead !== undefined && <ReadError what="The overview" read={pageRead} />}
            {settings.blocks.overview.length > 0 && (
                <div className="border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pt-2 pb-4">
                    <BlockGrid
                        ids={settings.blocks.overview}
                        onOpenItem={(ref) => void navigate({ to: "/item/$ref", params: { ref } })}
                    />
                    <Link
                        to="/settings"
                        hash="setting-blocks-overview"
                        className="work-link mt-2 inline-flex px-0 py-0 text-xs"
                        title="Choose the lists of the overview and their order in the settings"
                    >
                        Choose the lists of this page
                    </Link>
                </div>
            )}
            <WatchedBlock />
            <ProjectsIndex rows={stats} />
            {projects.data.map((project) => (
                <ProjectBlock
                    key={project}
                    project={project}
                    active={active?.get(project)}
                    issues={issues.filter((issue) => issue.project === project)}
                    pending={items.isPending || broken.isPending}
                />
            ))}
        </div>
    );
}

interface OverviewHeadProps {
    projects: string[];
    active?: Map<string, ItemLine[]>;
    attention?: AttentionLine[];
    today: string;
}

/** The counts of the head; each one is a link to the list it counts (W3-38). */
function OverviewHead({ projects, active: byProject, attention, today }: OverviewHeadProps) {
    const triage = useQueries({
        queries: projects.map(triageQuery),
        combine: (results) => ({
            pending: results.some((result) => result.isPending),
            failed: results.filter((result) => result.isError && result.data === undefined).length,
            total: results.reduce((sum, result) => sum + (result.data?.length ?? 0), 0),
            projects: projects
                .map((project, index) => ({ project, count: results[index]?.data?.length ?? 0 }))
                .filter((entry) => entry.count > 0),
        }),
    });
    const active =
        byProject === undefined ? undefined : [...byProject.values()].reduce((n, list) => n + list.length, 0);
    const counts = attention === undefined ? undefined : attentionCounts(attention);
    return (
        <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
            <h1 className="text-base font-medium">What needs you</h1>
            <p
                className="flex flex-wrap items-baseline gap-x-2 text-[0.8125rem] text-muted-foreground"
                aria-live="polite"
            >
                {triage.pending ? (
                    "Counting what waits for triage"
                ) : (
                    <TriageCount total={triage.total} projects={triage.projects} />
                )}
                {triage.failed > 0 && (
                    <span className="work-tone-danger">
                        Triage of {formatCount(triage.failed, "project")} could not be read, so it is not counted.
                    </span>
                )}
                {active !== undefined && (
                    <Link to="/all" search={{ state: ["active"] }} className="work-link inline py-0">
                        <span className="work-count text-foreground">{active}</span> active
                    </Link>
                )}
                {counts !== undefined && counts.overdue > 0 && (
                    <Link
                        to="/all"
                        search={{ dueTo: addDaysToKey(today, -1) }}
                        className="work-link inline py-0 work-tone-danger"
                    >
                        <span className="work-count text-inherit">{counts.overdue}</span> overdue
                    </Link>
                )}
                {counts !== undefined && counts["due-soon"] > 0 && (
                    <Link
                        to="/all"
                        search={{ dueFrom: today, dueTo: addDaysToKey(today, DUE_SOON_DAYS - 1) }}
                        className="work-link inline py-0"
                    >
                        <span className="work-count text-foreground">{counts["due-soon"]}</span> due this week
                    </Link>
                )}
                {counts !== undefined && counts.critical > 0 && (
                    <Link to="/all" search={{ severity: ["critical"] }} className="work-link inline py-0">
                        <LabelIcon kind="severity" value="critical" className="me-1 inline size-3 align-[-0.125em]" />
                        <span className="work-count text-foreground">{counts.critical}</span> critical
                    </Link>
                )}
                {counts !== undefined && counts.blocked > 0 && (
                    <Link to="/all" search={{ blocked: true }} className="work-link inline py-0">
                        <span className="work-count text-foreground">{counts.blocked}</span> blocked
                    </Link>
                )}
            </p>
        </header>
    );
}

/**
 * "N to triage in M projects" opens what it counts (principle 17): the triage of the one project, or the list of the
 * projects that have something to triage, each a link to its triage page.
 */
function TriageCount({ total, projects }: { total: number; projects: readonly { project: string; count: number }[] }) {
    const only = projects.length === 1 ? projects[0] : undefined;

    if (projects.length === 0) {
        return <span>Nothing to triage</span>;
    }

    if (only !== undefined) {
        return (
            <Link to="/p/$project/triage" params={{ project: only.project }} className="work-link inline py-0">
                <span className="work-count text-foreground">{total}</span> to triage in {only.project}
            </Link>
        );
    }

    return (
        <Popover>
            <PopoverTrigger asChild>
                <button type="button" className="work-link inline-flex items-baseline gap-1 py-0" data-triage-projects>
                    <span className="work-count text-foreground">{total}</span> to triage in
                    <span className="work-count text-foreground">{projects.length}</span> projects
                    <ChevronDown aria-hidden="true" className="size-3 self-center" />
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 p-1">
                <ul className="m-0 flex list-none flex-col p-0" aria-label="Projects with items to triage">
                    {projects.map(({ project, count }) => (
                        <li key={project}>
                            <Link
                                to="/p/$project/triage"
                                params={{ project }}
                                className="work-row work-side-link rounded-md border-0"
                                title={`Triage ${project}`}
                            >
                                <LabelIcon kind="project" value={project} />
                                <span className="work-row-title">{project}</span>
                                <span className="work-count ms-auto">{count} to triage</span>
                            </Link>
                        </li>
                    ))}
                </ul>
            </PopoverContent>
        </Popover>
    );
}

function Section({
    id,
    title,
    aside,
    children,
}: {
    id: string;
    title: string;
    aside?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section id={id} className="border-b border-[var(--work-hairline)] py-2" aria-labelledby={`${id}-title`}>
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 px-[var(--work-pad-x)]">
                <h2 id={`${id}-title`} className="text-[0.8125rem] font-medium">
                    {title}
                </h2>
                {aside}
            </div>
            {children}
        </section>
    );
}

const INDEX_COLUMNS: { key: ProjectStatsKey | "project"; label: string; numeric: boolean }[] = [
    { key: "project", label: "Project", numeric: false },
    { key: "open", label: "Open", numeric: true },
    { key: "active", label: "Active", numeric: true },
    { key: "spotted", label: "Spotted", numeric: true },
    { key: "waits", label: "To confirm", numeric: true },
    { key: "overdue", label: "Overdue", numeric: true },
    { key: "dueSoon", label: "Due this week", numeric: true },
    { key: "closedShare", label: "Closed", numeric: true },
    { key: "lastChange", label: "Last change", numeric: false },
];

/** Every project with its numbers, sortable by any column (M2-21). */
function ProjectsIndex({ rows }: { rows?: ProjectStats[] }) {
    const [sort, setSort] = useState<ProjectStatsKey | "project">("project");

    if (rows === undefined) {
        return (
            <Section id="projects-index" title="Projects">
                <ProjectLoading />
            </Section>
        );
    }

    const sorted = sortProjectStats(rows, sort);

    return (
        <Section id="projects-index" title="Projects">
            <div className="overflow-x-auto px-[var(--work-pad-x)]">
                <table className="w-full text-[0.8125rem]" data-projects-index>
                    <thead>
                        <tr className="text-[0.75rem] text-muted-foreground">
                            {INDEX_COLUMNS.map((column) => (
                                <th
                                    key={column.key}
                                    scope="col"
                                    aria-sort={
                                        sort === column.key
                                            ? column.key === "project"
                                                ? "ascending"
                                                : "descending"
                                            : "none"
                                    }
                                    className={cn(
                                        "py-1 ps-3 font-normal first:ps-0",
                                        column.numeric || column.key === "lastChange" ? "text-end" : "text-start"
                                    )}
                                >
                                    <button
                                        type="button"
                                        className={cn(
                                            "hover:text-foreground",
                                            sort === column.key && "text-foreground"
                                        )}
                                        onClick={() => setSort(column.key)}
                                    >
                                        {column.label}
                                    </button>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {sorted.map((row) => (
                            <tr
                                key={row.project}
                                className="border-t border-[var(--work-hairline)]"
                                data-project-row={row.project}
                            >
                                <th scope="row" className="py-1 text-start font-medium">
                                    <Link
                                        to="/p/$project"
                                        params={{ project: row.project }}
                                        className="inline-flex max-w-full hover:underline"
                                    >
                                        <LabelChip kind="project" value={row.project} />
                                    </Link>
                                </th>
                                <NumberCell value={row.open} />
                                <NumberCell value={row.active} />
                                <NumberCell value={row.spotted} to={{ project: row.project, triage: true }} />
                                <NumberCell value={row.waits} to={{ project: row.project, triage: true }} />
                                <NumberCell value={row.overdue} tone="danger" />
                                <NumberCell value={row.dueSoon} />
                                <td
                                    className="work-count whitespace-nowrap py-1 ps-3 text-end tabular-nums"
                                    title={`Closed: ${row.total - row.open} of ${formatCount(row.total, "item")} ${row.total - row.open === 1 ? "is" : "are"} done or dropped`}
                                    data-closed-share={row.closedShare}
                                >
                                    {row.total === 0 ? "" : `${row.closedShare}% closed`}
                                </td>
                                <td className="work-count whitespace-nowrap py-1 ps-3 text-end">
                                    <EventTime at={row.lastChange} label="Last change" />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </Section>
    );
}

function NumberCell({ value, tone, to }: { value: number; tone?: "danger"; to?: { project: string; triage: true } }) {
    const text = (
        <span
            className={cn(
                "work-count",
                value === 0 ? "opacity-50" : tone === "danger" ? "work-tone-danger" : "text-foreground"
            )}
        >
            {value}
        </span>
    );

    return (
        <td className="py-1 ps-3 text-end">
            {to !== undefined && value > 0 ? (
                <Link
                    to="/p/$project/triage"
                    params={{ project: to.project }}
                    className="relative hover:underline after:absolute after:-inset-x-2 after:-inset-y-1 after:content-['']"
                >
                    {text}
                </Link>
            ) : (
                text
            )}
        </td>
    );
}

interface ProjectBlockProps {
    project: string;
    /** The active items of the project, the last changed first. */
    active?: ItemLine[];
    issues: PairingIssue[];
    /** True while the reads of every project are on their way. */
    pending: boolean;
}

function ProjectBlock({ project, active = NO_LINES, issues, pending: sharedPending }: ProjectBlockProps) {
    const triage = useQuery(triageQuery(project));
    const epics = useQuery(workQuery("outline", { project, type: ["epic"] }, { project }));
    const changes = useQuery(lastChangeQuery(project));
    const epicRows = useMemo(() => (epics.data ? epicLines(epics.data) : []), [epics.data]);
    const counts = triage.data ? triageCounts(triage.data) : undefined;
    const triageTotal = triage.data?.length ?? 0;
    const lastChange = changes.data ? itemLines(changes.data)[0]?.updated : undefined;
    const pending = triage.isPending || epics.isPending || changes.isPending || sharedPending;
    const quiet = !pending && triageTotal === 0 && epicRows.length === 0 && active.length === 0 && issues.length === 0;
    const failed = [triage, epics, changes].filter((read) => read.isError);
    const [allIssues, setAllIssues] = useState(false);

    return (
        <section className="border-b border-[var(--work-hairline)] py-1.5" data-project={project}>
            <div className="flex h-9 items-center gap-3 px-[var(--work-pad-x)] text-[0.8125rem]">
                <Link
                    to="/p/$project"
                    params={{ project }}
                    className="inline-flex min-w-0 font-medium hover:underline focus-visible:underline"
                >
                    <LabelChip kind="project" value={project} />
                </Link>
                {counts !== undefined && <TriageCounts project={project} counts={counts} />}
                {active.length > 0 && (
                    <span className="whitespace-nowrap text-muted-foreground">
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
                <EventTime
                    at={lastChange}
                    label="Last change"
                    prefix="changed"
                    className="work-count ml-auto whitespace-nowrap"
                />
            </div>
            {failed.map((read) => (
                <ReadError
                    key={String(read.error)}
                    error={read.error}
                    onRetry={() => void read.refetch()}
                    kept={read.data !== undefined}
                />
            ))}
            {pending && !quiet && <ProjectLoading />}
            {!pending && (epicRows.length > 0 || active.length > 0) && (
                <div className={cn("grid gap-x-6", epicRows.length > 0 && active.length > 0 && "md:grid-cols-2")}>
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
                    {/* Only active items (W1-53); what changed lately is the digest above. */}
                    {active.length > 0 && (
                        <Column
                            label="Active, the last changed first"
                            more={moreLink(project, active.length - ACTIVE_SHOWN, "active", { state: ["active"] })}
                        >
                            {active.slice(0, ACTIVE_SHOWN).map((line) => (
                                <ItemRowLink key={line.ref} project={project} line={line} />
                            ))}
                        </Column>
                    )}
                </div>
            )}
            {issues.length > 0 && (
                <Column label="Pairings that need a look" more={null}>
                    {(allIssues ? issues : issues.slice(0, ISSUES_SHOWN)).map((issue) => (
                        <IssueRow
                            key={`${issue.ref}${issue.pairing.connector}${issue.pairing.remoteKey}`}
                            project={project}
                            issue={issue}
                        />
                    ))}
                    {issues.length > ISSUES_SHOWN && (
                        <button
                            type="button"
                            className="work-link px-[var(--work-pad-x)] text-xs"
                            aria-expanded={allIssues}
                            onClick={() => setAllIssues((open) => !open)}
                        >
                            {allIssues ? "Show fewer" : `Show all ${issues.length}`}
                        </button>
                    )}
                </Column>
            )}
        </section>
    );
}

/** The rest of a column, as a workspace filtered to it. */
function moreLink(project: string, hidden: number, what: string, search: Partial<WorkSearch>): ReactNode {
    if (hidden <= 0) {
        return null;
    }

    return (
        <Link to="/p/$project" params={{ project }} search={search} className="work-link whitespace-nowrap py-0">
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
            className="work-link flex min-w-0 flex-wrap items-center gap-x-2 py-0.5"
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
            <div className="flex h-6 items-center justify-between gap-2 px-[var(--work-pad-x)] text-[0.6875rem] text-muted-foreground">
                <span className="truncate">{label}</span>
                {more}
            </div>
            <div className="work-rows">{children}</div>
        </div>
    );
}

function EpicRow({ project, epic }: { project: string; epic: EpicLine }) {
    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ under: epic.ref }}
            className="work-row"
            style={{ paddingInlineStart: `calc(var(--work-pad-x) + ${epic.depth} * 1rem)` }}
            data-epic={epic.ref}
        >
            <TypeGlyph type="epic" />
            <span className="work-row-title" title={epic.title}>
                {epic.title}
            </span>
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

/** One active item: type, ref and title first; the worker gives up its room before the title does (W1-54). */
function ItemRowLink({ project, line }: { project: string; line: ItemLine }) {
    const { settings } = useWorkSettings();

    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ item: line.ref }}
            className="work-row"
            title={line.title}
            data-item={line.ref}
        >
            <StateGlyph state={line.state} />
            <TypeGlyph type={line.type} />
            <span className="work-ref">{line.ref}</span>
            <span className="work-row-title" title={line.title}>
                {line.title}
            </span>
            {/* At a half-width column the worker label would cut the title; it shows only on a wide window and stays
                in the row's tooltip. */}
            {line.worker !== undefined && (
                <span className="hidden max-w-40 min-w-0 text-[0.75rem] text-muted-foreground 2xl:inline-flex">
                    <WorkerName who={line.worker} />
                </span>
            )}
            <TimeCell
                at={line.updated}
                kind="updated"
                state={isOneOf(ITEM_STATES, line.state) ? line.state : "active"}
                options={settings.time}
                className="work-count w-16 flex-none whitespace-nowrap text-end"
            />
        </Link>
    );
}

/**
 * A pairing that needs a look. The title opens the item here and the pairing opens the item outside, so the row is
 * two links side by side and not one link that holds the other.
 */
function IssueRow({ project, issue }: { project: string; issue: PairingIssue }) {
    const tone = issue.state === "failed" ? "work-tone-danger" : "work-tone-warn";

    return (
        <div className="work-row" title={issue.note} data-pairing-issue={issue.state}>
            <Link
                to="/p/$project"
                params={{ project }}
                search={{ item: issue.ref }}
                className="flex min-w-0 flex-1 items-center gap-2 self-stretch hover:underline"
            >
                <Link2Off className={cn("size-3.5 flex-none", tone)} />
                <span className="work-row-title">{issue.title}</span>
            </Link>
            <PairingLink pairing={issue.pairing} className="max-w-48 flex-none truncate text-[0.75rem]" />
            <span className={cn("w-14 flex-none text-end text-[0.75rem]", tone)}>
                {issue.state === "failed" ? "Failed" : "Drift"}
            </span>
        </div>
    );
}

/** A type as the label's icon in its colour, with the type's word in the tooltip. */
function TypeGlyph({ type }: { type: string }) {
    return (
        <span className="work-glyph" title={labelWords("type", type)}>
            <LabelIcon kind="type" value={type} />
        </span>
    );
}
