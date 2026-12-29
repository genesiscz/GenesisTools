/**
 * The timeline view: the rows of the outline on a time scale. A node with a start and a due day is a bar, a node with
 * only a due day is a marker (a milestone when its start is the same day), the others get a lane to draw dates on, and
 * a parent shows the span of its children as a quiet range. Dragging a bar, an end of it, or across an empty lane writes
 * `start` and `due` through `edit`; the bar stays where it was dropped until the store answers, and goes back when the
 * store refuses. The edit hook puts each drop on the undo stack with one note.
 */
import { DisplayRow } from "@app/work/ui/components/DisplayRow";
import { InlineError, ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { CreateAction } from "@app/work/ui/features/create";
import { allOutlineParams } from "@app/work/ui/features/grid/data";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { publishListOrder } from "@app/work/ui/lib/list-order";
import { outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings, WORK_SETTING_DETAILS } from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { CircleHelp, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod/mini";
import { linkReadParams, linksOf } from "../views/link-reads";
import { SprintsMenu, sprintBand, useSprints } from "./Sprints";
import { clampLeft, DEFAULT_LEFT, TimelineChart, type TimelineChartHandle } from "./TimelineChart";
import styles from "./timeline.module.css";
import {
    buildRows,
    criticalPath,
    type DaySpan,
    type DependencyLink,
    datedNodes,
    groupByWorker,
    isoOf,
    lastDay,
    localToday,
    markOf,
    type PlanDates,
    scheduleConflicts,
    spanDates,
    spanLabel,
    TIMELINE_ZOOMS,
    type TimelineRow,
    type TimelineZoom,
    timelineRange,
} from "./timeline-model";

export type TimelineViewProps = WorkViewProps;

const ZOOM_LABEL: Record<TimelineZoom, string> = { day: "Day", week: "Week", month: "Month" };

const ROW_MODES = ["tree", "worker"] as const;
type RowMode = (typeof ROW_MODES)[number];
const ROW_LABEL: Record<RowMode, string> = { tree: "Tree", worker: "By worker" };

/**
 * This browser's own timeline choices: the width of the title column and the arrows. They are a look on one screen,
 * not a setting of the store, so they stay in localStorage (the store's "web.settings" has no timeline key).
 */
const PREFS_KEY = "gt-work-timeline";
const prefsSchema = z.catch(
    z.object({
        left: z.catch(z.number(), DEFAULT_LEFT),
        dependencies: z.catch(z.boolean(), true),
    }),
    { left: DEFAULT_LEFT, dependencies: true }
);
type TimelinePrefs = z.output<typeof prefsSchema>;

function readPrefs(): TimelinePrefs {
    try {
        const raw: unknown = SafeJSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
        const prefs = prefsSchema.parse(raw);
        return { ...prefs, left: clampLeft(prefs.left) };
    } catch (error) {
        console.debug("timeline: the saved choices do not read, so the defaults hold", error);
        return prefsSchema.parse({});
    }
}

function usePrefs(): [TimelinePrefs, (patch: Partial<TimelinePrefs>) => void] {
    const [prefs, setPrefs] = useState(readPrefs);
    const update = (patch: Partial<TimelinePrefs>): void => {
        setPrefs((was) => {
            const next = { ...was, ...patch };

            try {
                localStorage.setItem(PREFS_KEY, SafeJSON.stringify(next));
            } catch (error) {
                console.debug("timeline: the choices are not saved in this browser", error);
            }

            return next;
        });
    };

    return [prefs, update];
}

/** A dropped bar's dates, until the store's answer is in the cache. The token tells two drops of one item apart. */
interface PendingDates {
    dates: PlanDates;
    token: number;
}

function withPending(nodes: readonly OutlineNode[], pending: ReadonlyMap<string, PendingDates>): OutlineNode[] {
    if (pending.size === 0) {
        return nodes.slice();
    }

    return nodes.map((node) => {
        const drop = pending.get(node.ref);
        return drop === undefined ? node : { ...node, ...drop.dates };
    });
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

/**
 * The outline of one project, or of every project under one row each when the project is "" (the /all page, M2-27). The
 * filters the store does not know (for, the due range, not judged) are refined here, as the grid does.
 */
function useTimelineOutline(project: string, search: WorkSearch) {
    const { for: forWhom, dueFrom, dueTo } = search;
    const notJudged = search.severity?.includes("none") ? search.severity.join(",") : undefined;
    const select = useCallback(
        (data: OutlineResult) =>
            refineOutline(data, {
                for: forWhom,
                dueFrom,
                dueTo,
                severity: notJudged === undefined ? undefined : search.severity,
            }),
        [forWhom, dueFrom, dueTo, notJudged]
    );
    const query =
        project.length === 0
            ? workQuery("outline", allOutlineParams(search))
            : workQuery("outline", outlineParams(project, search), { project });

    return useQuery({ ...query, select, placeholderData: keepPreviousData });
}

export function TimelineView({ project, search, onSearchChange, onOpenItem }: TimelineViewProps) {
    const outline = useTimelineOutline(project, search);
    const edit = useWorkWrite("edit");
    const [settings, setSettings] = useWorkSettings(project.length > 0 ? project : undefined);
    const [prefs, setPrefs] = usePrefs();
    const chart = useRef<TimelineChartHandle>(null);
    const drops = useRef(0);
    // The scale is part of the URL, so a reload and a shared link keep it.
    const zoom: TimelineZoom = search.zoom ?? "week";
    const setZoom = (next: string): void => {
        const picked = TIMELINE_ZOOMS.find((value) => value === next);

        if (picked !== undefined) {
            onSearchChange({ zoom: picked });
        }
    };
    // On a real project most items have no day, so the chart can show only the dated ones and the path to each.
    const datedOnly = search.dated === true;
    // The rows follow the tree, or hang under one head per worker (M2-27); the URL's group key keeps the choice.
    const rowMode: RowMode = search.group === "worker" ? "worker" : "tree";
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const [pending, setPending] = useState<ReadonlyMap<string, PendingDates>>(() => new Map());
    // A drag the store did not save: what stayed, the store's reason, and the same write again behind Retry.
    const [failure, setFailure] = useState<{ words: string; retry: () => void }>();
    const [today] = useState(() => localToday());
    // Sprints belong to one project: the page of one, or the page across projects narrowed to one (w_jdvvcrif).
    const sprintProject = project.length > 0 ? project : search.projects?.length === 1 ? search.projects[0] : undefined;
    const sprints = useSprints(sprintProject);
    const band = useMemo(() => sprintBand(sprints), [sprints]);

    const all = useMemo(
        () => (outline.data === undefined ? [] : withPending(outline.data.nodes, pending)),
        [outline.data, pending]
    );

    // The blockers' refs feed the arrows and the date conflicts; hiding the arrows keeps the conflicts. The outline
    // counts them, and one batched read names them all.
    const blocked = useMemo(
        () => [...new Set(all.filter((node) => node.blockedBy > 0).map((node) => node.ref))],
        [all]
    );
    const linkRead = useQuery({
        ...workQuery("batch", linkReadParams(blocked)),
        enabled: blocked.length > 0,
        staleTime: 30_000,
        placeholderData: keepPreviousData,
    });
    const links = useMemo<DependencyLink[]>(
        () =>
            linksOf(linkRead.data ?? [])
                .filter((ref) => ref.kind === "blocks")
                .map((ref) => ({ from: ref.from, to: ref.to })),
        [linkRead.data]
    );

    const nodes = useMemo(() => {
        const grouped = rowMode === "worker" ? groupByWorker(all) : all;
        return datedOnly ? datedNodes(grouped) : grouped;
    }, [all, datedOnly, rowMode]);
    const conflicts = useMemo(() => scheduleConflicts(all, links), [all, links]);
    const rows = useMemo(
        () => buildRows(nodes, collapsed, { today, derive: settings.deriveEpicDates, conflicts }),
        [nodes, collapsed, today, settings.deriveEpicDates, conflicts]
    );
    const items = useMemo(() => all.filter((node) => node.type !== "project"), [all]);
    const marks = useMemo(() => items.map((node) => markOf(node)), [items]);
    const range = useMemo(() => timelineRange(marks, today), [marks, today]);
    const critical = useMemo(() => {
        const ends = new Map<string, number>();

        for (const row of rows) {
            const end = lastDay(row.mark);

            if (end !== undefined && !ends.has(row.node.ref)) {
                ends.set(row.node.ref, end);
            }
        }

        return criticalPath(ends, links);
    }, [rows, links]);
    // The item page walks the rows in the order the chart shows them; a worker head is no item.
    const walkRefs = useMemo(
        () => [...new Set(rows.filter((row) => row.node.type !== "project").map((row) => row.node.ref))],
        [rows]
    );
    useEffect(() => publishListOrder(`${project}:timeline`, walkRefs), [project, walkRefs]);

    if (outline.isPending) {
        return <LoadingRows />;
    }

    // Nothing read yet: the failure stands in the chart's place. Rows of an earlier read stay, under one line.
    if (outline.isError && outline.data === undefined) {
        return <ReadError what="The timeline" error={outline.error} onRetry={() => void outline.refetch()} />;
    }

    const due = isoOf(today + 4);

    if (nodes.length === 0) {
        return (
            <div className="work-note">
                <p className="font-medium text-foreground">Nothing to place on the timeline</p>
                {datedOnly ? (
                    <p>
                        No item of this view has a start or a due day.{" "}
                        <button
                            type="button"
                            className="work-link"
                            onClick={() => onSearchChange({ dated: undefined })}
                        >
                            Show the items without a day
                        </button>
                    </p>
                ) : (
                    <>
                        <p>No item matches this view. Clear a filter, or add an item with a due day.</p>
                        <div className="flex flex-wrap items-center gap-2">
                            <CreateAction label="New item" prefill={{ project, parent: search.under, due }} />
                            <button
                                type="button"
                                className="work-link"
                                onClick={() =>
                                    onSearchChange({
                                        state: undefined,
                                        type: undefined,
                                        severity: undefined,
                                        tag: undefined,
                                        tagMode: undefined,
                                        notTag: undefined,
                                        worker: undefined,
                                        for: undefined,
                                        q: undefined,
                                        dueFrom: undefined,
                                        dueTo: undefined,
                                    })
                                }
                            >
                                Clear the filters
                            </button>
                        </div>
                    </>
                )}
            </div>
        );
    }

    const bars = marks.filter((mark) => mark.kind === "bar").length;
    const markers = marks.filter((mark) => mark.kind === "marker").length;
    const undated = marks.length - bars - markers;
    const late = rows.filter((row) => row.late).length;
    const problems = rows.filter((row) => row.conflict !== undefined).length;

    const toggle = (key: string): void => {
        setCollapsed((previous) => {
            const next = new Set(previous);

            if (!next.delete(key)) {
                next.add(key);
            }

            return next;
        });
    };

    const commit = (row: TimelineRow, span: DaySpan): void => {
        const ref = row.node.ref;
        // A one-day mark keeps its kind: a due-day marker writes the due day, a milestone or a new one writes both.
        const both = span.len === 0 && (row.mark.kind !== "marker" || row.mark.both === true);
        const dates = spanDates(range.origin, span, both);
        drops.current += 1;
        const token = drops.current;
        setFailure(undefined);
        setPending((previous) => new Map(previous).set(ref, { dates, token }));

        // The hook's note confirms the drop and takes it back, because a drag is easy to make by mistake.
        edit.mutateAsync({
            params: { ref, ...dates },
            call: { project: row.node.project },
            optimistic: (cached) => patchOutline(cached, [ref], dates),
            undo: `${row.node.title}: ${spanLabel(range.origin, span, both)}`,
        })
            .catch((error: unknown) => {
                // The cached rows are already back; the person reads the store's reason in the bar above.
                console.debug("timeline: the store refused new dates for", ref, error);
                setFailure({
                    words: `Not saved: "${row.node.title}" keeps its dates. ${refusalWords(error)}`,
                    retry: () => commit(row, span),
                });
            })
            .finally(() => {
                setPending((previous) => {
                    if (previous.get(ref)?.token !== token) {
                        return previous;
                    }

                    const next = new Map(previous);
                    next.delete(ref);
                    return next;
                });
            });
    };

    return (
        <div className={styles.frame}>
            <div className="work-bar">
                <SegmentedControl
                    label="Zoom"
                    value={zoom}
                    onValueChange={setZoom}
                    options={TIMELINE_ZOOMS.map((value) => ({ value, label: ZOOM_LABEL[value] }))}
                />
                <button type="button" className="work-link" onClick={() => chart.current?.goToToday()}>
                    Today
                </button>
                {sprintProject !== undefined && <SprintsMenu project={sprintProject} sprints={sprints} />}
                <Popover>
                    <PopoverTrigger asChild>
                        <Button variant="ghost" size="sm" aria-label="Display" data-e2e="work-timeline-display">
                            <SlidersHorizontal className="size-3.5" />
                            Display
                        </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-80 p-3">
                        <div className="grid gap-3">
                            <DisplayRow
                                label="Rows"
                                detail="The outline's tree, or one group per worker with the items each one holds."
                            >
                                <SegmentedControl
                                    label="Rows"
                                    value={rowMode}
                                    onValueChange={(next) =>
                                        onSearchChange({ group: next === "worker" ? "worker" : undefined })
                                    }
                                    options={ROW_MODES.map((value) => ({ value, label: ROW_LABEL[value] }))}
                                />
                            </DisplayRow>
                            <DisplaySwitch
                                label="Dated items only"
                                detail="Hide the items without a day, and keep the path to each dated one."
                                checked={datedOnly}
                                e2e="work-timeline-dated"
                                onChange={(on) => onSearchChange({ dated: on ? true : undefined })}
                            />
                            <DisplaySwitch
                                label="Dependencies"
                                detail="Arrows from each blocker to the item it blocks; the critical path is bold, a late arrow red."
                                checked={prefs.dependencies}
                                onChange={(on) => setPrefs({ dependencies: on })}
                            />
                            <DisplaySwitch
                                label="Epic dates from children"
                                detail={`${WORK_SETTING_DETAILS.deriveEpicDates} Kept in the settings for every project.`}
                                checked={settings.deriveEpicDates}
                                onChange={(on) => setSettings({ deriveEpicDates: on }, "global")}
                            />
                            <DisplayRow
                                label="Title column"
                                detail="Drag the edge of the column, or focus it and use the arrows."
                            >
                                <span className="work-count">{prefs.left} px</span>
                                <button
                                    type="button"
                                    className="work-link"
                                    disabled={prefs.left === DEFAULT_LEFT}
                                    onClick={() => setPrefs({ left: DEFAULT_LEFT })}
                                >
                                    Reset
                                </button>
                            </DisplayRow>
                        </div>
                    </PopoverContent>
                </Popover>
                <Legend />
                <span className="work-count">
                    {plural(bars, "item", "items")} with a start and a due day, {markers} with a due day only, {undated}{" "}
                    without dates
                    {late > 0 ? `, ${late} overdue` : ""}
                    {problems > 0 ? `, ${plural(problems, "schedule problem", "schedule problems")}` : ""}
                    {linkRead.isError ? ", the dependency arrows could not be read" : ""}
                    {outline.data.truncated ? ", the outline is cut short" : ""}
                </span>
                {pending.size > 0 && <span className="work-count">Saving</span>}
                {failure !== undefined && (
                    <InlineError error={failure.words} onRetry={failure.retry} className="m-0 ml-auto" />
                )}
            </div>
            {outline.isError && (
                <ReadError what="The timeline" error={outline.error} onRetry={() => void outline.refetch()} kept />
            )}
            {bars + markers === 0 && (
                <p className={styles.notice}>
                    None of these items has a due day yet. Drag across an item's row to give it a start and a due day,
                    or double-click the row for one day.
                </p>
            )}
            <div className={styles.chart}>
                <TimelineChart
                    handle={chart}
                    rows={rows}
                    origin={range.origin}
                    days={range.days}
                    today={today}
                    zoom={zoom}
                    selected={search.item}
                    left={prefs.left}
                    onLeftChange={(left) => setPrefs({ left: clampLeft(left) })}
                    links={prefs.dependencies ? links : []}
                    critical={critical}
                    onOpen={onOpenItem}
                    onToggle={toggle}
                    onCommit={commit}
                    sprint={band}
                    time={settings.time}
                />
            </div>
        </div>
    );
}

interface DisplaySwitchProps {
    label: string;
    detail: string;
    checked: boolean;
    e2e?: string;
    onChange: (on: boolean) => void;
}

function DisplaySwitch({ label, detail, checked, e2e, onChange }: DisplaySwitchProps) {
    return (
        <label className="flex items-start gap-3 text-sm">
            <span className="flex-1">
                <span className="block font-medium">{label}</span>
                <span className="block text-xs text-muted-foreground">{detail}</span>
            </span>
            <Switch aria-label={label} checked={checked} onCheckedChange={onChange} data-e2e={e2e} />
        </label>
    );
}

/** What each mark of the chart means (W1-48). */
const LEGEND: { swatch: string; text: string }[] = [
    {
        swatch: "bar",
        text: "A bar: an item with a start and a due day. Drag it to move it, drag an end to change one day.",
    },
    {
        swatch: "marker",
        text: "A diamond: a due day only. A square one is a milestone, its start and due on the same day.",
    },
    { swatch: "summary", text: "A thin line: the days the dated items below a parent cover; the dark part is done." },
    { swatch: "late", text: "Red: overdue, still open after its due day." },
    {
        swatch: "conflict",
        text: "An amber edge: a schedule problem, such as an end after its parent's due day. Hover for the reason.",
    },
    { swatch: "derived", text: "A dashed bar: an epic's dates taken from its children (Display, Epic dates)." },
    {
        swatch: "link",
        text: "An arrow: a blocker to the item it blocks; bold on the critical path, red when it runs backwards.",
    },
    { swatch: "today", text: "The coloured line: today." },
    { swatch: "lane", text: "An empty row: drag across it to give the item dates, or double-click it for one day." },
];

function Legend() {
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" aria-label="Legend">
                    <CircleHelp className="size-3.5" />
                    Legend
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-96 p-3">
                <ul className="grid gap-2 text-sm">
                    {LEGEND.map((entry) => (
                        <li key={entry.swatch} className="flex items-start gap-3">
                            <span className={styles.swatch} data-swatch={entry.swatch} aria-hidden="true" />
                            <span>{entry.text}</span>
                        </li>
                    ))}
                </ul>
            </PopoverContent>
        </Popover>
    );
}
