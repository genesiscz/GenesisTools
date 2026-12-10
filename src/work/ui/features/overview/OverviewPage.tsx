import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { CHANGE_BUCKET_FACE, type Digest, digestOf } from "@app/work/ui/features/activity/activity-model";
import { useSeenCursor } from "@app/work/ui/features/activity/seen";
import { WatchedBlock } from "@app/work/ui/features/comments/WatchedBlock";
import { CreateAction } from "@app/work/ui/features/create";
import { RecentPlaces } from "@app/work/ui/features/views/ViewsSidebar";
import { dayKey, formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { severityFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Progress } from "@genesiscz/utils/ui/arc/progress/progress";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import type { TriageGroup } from "@genesiscz/utils/work/read";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderKanban, Link2Off } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
    ATTENTION_LABEL,
    ATTENTION_ORDER,
    type AttentionKind,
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
const ATTENTION_SHOWN = 10;
const ACTIVE_LIMIT = 2000;
const OUTLINE_LIMIT = 20000;
const DIGEST_LIMIT = 500;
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

/** "now", "5 min ago", "yesterday", then the day: the dashboard's one relative date (W1-37). */
function age(iso: string | undefined): string {
    return iso === undefined ? "" : formatDate(iso, "relative");
}

/** What needs the owner: what is late or blocked across projects, what changed since the last look, the projects
    with their numbers, then per project its triage, open epics, active work and broken pairings. */
export function OverviewPage() {
    const projects = useQuery(workQuery("projects", {}));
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

    if (projects.isError) {
        return <ErrorNote error={projects.error} />;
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

    return (
        <div className="flex flex-col" data-overview>
            <OverviewHead projects={projects.data} active={active} attention={attention} today={today} />
            {items.isError && <ErrorNote error={items.error} />}
            {broken.isError && <ErrorNote error={broken.error} />}
            {outline.isError && <ErrorNote error={outline.error} />}
            <AttentionBlock lines={attention} truncated={outline.data?.truncated === true} />
            <DigestBlock />
            <Section id="recent-places" title="Recent">
                <RecentPlaces />
            </Section>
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
            total: results.reduce((sum, result) => sum + (result.data?.length ?? 0), 0),
            projects: projects.filter((_, index) => (results[index]?.data?.length ?? 0) > 0),
        }),
    });
    const active =
        byProject === undefined ? undefined : [...byProject.values()].reduce((n, list) => n + list.length, 0);
    const counts = attention === undefined ? undefined : attentionCounts(attention);
    const onlyTriage = triage.projects.length === 1 ? triage.projects[0] : undefined;

    return (
        <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
            <h1 className="text-base font-medium">What needs you</h1>
            <p
                className="flex flex-wrap items-baseline gap-x-2 text-[0.8125rem] text-muted-foreground"
                aria-live="polite"
            >
                {triage.pending ? (
                    "Counting what waits for triage"
                ) : onlyTriage !== undefined ? (
                    <Link to="/p/$project/triage" params={{ project: onlyTriage }} className="work-link inline py-0">
                        <span className="work-count text-foreground">{triage.total}</span> to triage in {onlyTriage}
                    </Link>
                ) : (
                    <a href="#projects-index" className="work-link inline py-0">
                        <span className="work-count text-foreground">{triage.total}</span> to triage in{" "}
                        <span className="work-count text-foreground">{triage.projects.length}</span>{" "}
                        {triage.projects.length === 1 ? "project" : "projects"}
                    </a>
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
                        <span className="work-count text-foreground">{counts.critical}</span> critical
                    </Link>
                )}
                {counts !== undefined && counts.blocked > 0 && (
                    <a href="#needs" className="work-link inline py-0">
                        <span className="work-count text-foreground">{counts.blocked}</span> blocked
                    </a>
                )}
            </p>
        </header>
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

/** Late, due this week, Critical or blocked work across projects, most urgent first (W3-38). */
function AttentionBlock({ lines, truncated }: { lines?: AttentionLine[]; truncated: boolean }) {
    const [only, setOnly] = useState<AttentionKind | undefined>(undefined);
    const [all, setAll] = useState(false);

    if (lines === undefined) {
        return (
            <Section id="needs" title="Late, due soon, critical or blocked">
                <ProjectLoading />
            </Section>
        );
    }

    const counts = attentionCounts(lines);
    const shown = only === undefined ? lines : lines.filter((line) => line.kinds.includes(only));
    const visible = all ? shown : shown.slice(0, ATTENTION_SHOWN);

    return (
        <Section
            id="needs"
            title="Late, due soon, critical or blocked"
            aside={
                lines.length > 0 && (
                    <span
                        className="flex flex-wrap items-center gap-1 text-[0.75rem]"
                        role="group"
                        aria-label="Show only"
                    >
                        {ATTENTION_ORDER.filter((kind) => counts[kind] > 0).map((kind) => (
                            <button
                                key={kind}
                                type="button"
                                aria-pressed={only === kind}
                                className={cn(
                                    "rounded-sm px-1.5 py-0.5 text-muted-foreground hover:text-foreground",
                                    only === kind && "bg-[var(--accent)] text-foreground"
                                )}
                                onClick={() => setOnly(only === kind ? undefined : kind)}
                                data-attention-filter={kind}
                            >
                                <span className="work-count">{counts[kind]}</span> {ATTENTION_LABEL[kind].toLowerCase()}
                            </button>
                        ))}
                    </span>
                )
            }
        >
            {truncated && (
                <p className="px-[var(--work-pad-x)] text-[0.75rem] work-tone-warn">
                    The store holds more open items than one read returns, so this list may miss some.
                </p>
            )}
            {lines.length === 0 ? (
                <p className="px-[var(--work-pad-x)] text-[0.8125rem] text-muted-foreground">
                    Nothing is late, due this week, critical or blocked.
                </p>
            ) : (
                <div className="work-rows">
                    {visible.map((line) => (
                        <AttentionRow key={line.ref} line={line} />
                    ))}
                    {shown.length > ATTENTION_SHOWN && (
                        <button type="button" className="work-link px-[var(--work-pad-x)]" onClick={() => setAll(!all)}>
                            {all ? "Show fewer" : `Show all ${shown.length}`}
                        </button>
                    )}
                </div>
            )}
        </Section>
    );
}

function TypeGlyph({ type }: { type: string }) {
    const face = typeFace(type);
    const Icon = face.icon;
    return (
        <span className="work-glyph" title={face.label}>
            <Icon className={cn("size-3.5", toneClass(face.tone))} />
        </span>
    );
}

function reasonText(line: AttentionLine, kind: AttentionKind): string {
    if ((kind === "overdue" || kind === "due-soon") && line.due !== undefined) {
        return `${kind === "overdue" ? "Was due" : "Due"} ${formatDate(line.due, "relative")}`;
    }

    if (kind === "blocked") {
        return `Blocked by ${line.blockedBy}`;
    }

    return ATTENTION_LABEL[kind];
}

function AttentionRow({ line }: { line: AttentionLine }) {
    const severity = severityFace(line.severity);

    return (
        <Link
            to="/p/$project"
            params={{ project: line.project }}
            search={{ item: line.ref }}
            className="work-row"
            data-attention={line.kinds.join(" ")}
        >
            <TypeGlyph type={line.type} />
            <span className="work-ref">{line.ref}</span>
            <span className="work-row-title" title={line.title}>
                {line.title}
            </span>
            <span className="flex flex-none items-center gap-2 text-[0.75rem]">
                {line.kinds.map((kind) => (
                    <span
                        key={kind}
                        className={cn(
                            "whitespace-nowrap",
                            kind === "overdue" || kind === "critical"
                                ? "work-tone-danger"
                                : kind === "blocked"
                                  ? "work-tone-warn"
                                  : "text-muted-foreground"
                        )}
                        title={kind === "critical" ? severity?.label : undefined}
                    >
                        {reasonText(line, kind)}
                    </span>
                ))}
            </span>
            <span className="work-count hidden w-24 truncate text-end md:inline">{line.project}</span>
        </Link>
    );
}

/** What changed since this browser last looked (M2-10, M3-8): counts per kind, each a link to the activity page. */
function DigestBlock() {
    const { cursor, since, markSeen } = useSeenCursor();
    const changes = useQuery({
        ...workQuery("changes", { since: since ?? 0, limit: DIGEST_LIMIT }),
        enabled: since !== undefined,
    });
    const digest: Digest | undefined = useMemo(
        () => (changes.data ? digestOf(changes.data.changes) : undefined),
        [changes.data]
    );
    const sinceLabel = cursor !== undefined ? formatDate(cursor.ts, "dayTime") : "the last day";
    const sinceParam = typeof since === "number" ? String(since) : since;

    return (
        <Section
            id="since"
            title="Since you last looked"
            aside={
                <>
                    <span className="text-[0.75rem] text-muted-foreground" data-digest-since>
                        {digest === undefined
                            ? `Reading the changes since ${sinceLabel}`
                            : digest.total === 0
                              ? `Nothing changed since ${sinceLabel}`
                              : `${digest.items} ${digest.items === 1 ? "item" : "items"} changed since ${sinceLabel}`}
                        {digest !== undefined && digest.own > 0 && ` · ${digest.own} of your own not counted`}
                        {changes.data !== undefined &&
                            changes.data.changes.length >= DIGEST_LIMIT &&
                            ` · counted from the newest ${DIGEST_LIMIT} changes only`}
                    </span>
                    {changes.data !== undefined && (
                        <Button
                            variant="quiet"
                            size="sm"
                            className="ml-auto"
                            onClick={() => markSeen(changes.data.head)}
                            data-mark-seen
                        >
                            Mark all as seen
                        </Button>
                    )}
                </>
            }
        >
            {changes.isError && <ErrorNote error={changes.error} />}
            {digest !== undefined && digest.lines.length > 0 && (
                <ul className="flex flex-wrap gap-x-4 gap-y-1 px-[var(--work-pad-x)] text-[0.8125rem]" data-digest>
                    {digest.lines.map((line) => (
                        <li key={line.bucket}>
                            <Link
                                to="/activity"
                                search={{
                                    what: line.bucket,
                                    ...(sinceParam !== undefined ? { since: sinceParam } : {}),
                                }}
                                className="work-link inline py-0"
                                data-digest-bucket={line.bucket}
                            >
                                <span className="work-count text-foreground">{line.count}</span>{" "}
                                {line.count === 1
                                    ? (CHANGE_BUCKET_FACE[line.bucket].one ?? CHANGE_BUCKET_FACE[line.bucket].label)
                                    : CHANGE_BUCKET_FACE[line.bucket].label}
                            </Link>
                        </li>
                    ))}
                    <li>
                        <Link
                            to="/activity"
                            search={sinceParam !== undefined ? { since: sinceParam } : {}}
                            className="work-link inline py-0"
                        >
                            All changes
                        </Link>
                    </li>
                </ul>
            )}
            {digest !== undefined && Object.keys(digest.projects).length > 1 && (
                <p className="px-[var(--work-pad-x)] pt-1 text-[0.75rem] text-muted-foreground">
                    {Object.entries(digest.projects)
                        .sort(([, a], [, b]) => b - a)
                        .map(([project, n]) => `${project} ${n}`)
                        .join(" · ")}
                </p>
            )}
        </Section>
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
                                        className="hover:underline"
                                    >
                                        {row.project}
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
                                    title={`${row.total - row.open} of ${row.total} items are done or dropped`}
                                    data-closed-share={row.closedShare}
                                >
                                    {row.total === 0 ? "" : `${row.closedShare}%`}
                                </td>
                                <td className="work-count whitespace-nowrap py-1 ps-3 text-end" title={row.lastChange}>
                                    {age(row.lastChange)}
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
    const errors = [triage.error, epics.error, changes.error].filter((error) => error !== null);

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
                <span className="work-count ml-auto whitespace-nowrap" title={lastChange}>
                    {lastChange !== undefined ? `changed ${age(lastChange)}` : ""}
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
                    {issues.slice(0, ISSUES_SHOWN).map((issue) => (
                        <IssueRow
                            key={`${issue.ref}${issue.connector}${issue.remoteKey}`}
                            project={project}
                            issue={issue}
                        />
                    ))}
                    {issues.length > ISSUES_SHOWN && (
                        <p className="work-row text-muted-foreground">
                            {issues.length - ISSUES_SHOWN} more:{" "}
                            <code className="work-ref">{toolCommand("work sync")}</code> lists them
                        </p>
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
            className="work-link flex min-w-0 items-center gap-2 py-0.5"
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
    return (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ item: line.ref }}
            className="work-row"
            title={line.worker !== undefined ? `${line.title} · ${line.worker}` : line.title}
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
                <span className="work-count hidden max-w-28 truncate 2xl:inline-block" title={line.worker}>
                    {line.worker}
                </span>
            )}
            <span className="work-count w-16 flex-none whitespace-nowrap text-end" title={line.updated}>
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
