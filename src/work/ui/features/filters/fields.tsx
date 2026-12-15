/**
 * The fields of the add-filter menu: their options with counts that equal the rows a pick shows (W1-17, W3-34), and
 * the patch each pick sends. State, type, severity, tag and worker take several values (W2-35); a tag can also be
 * excluded, and several tags can be asked for all at once (M2-9, M3-19).
 */
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import {
    assigneeLabel,
    creatorLabel,
    facetBase,
    facetCounts,
    parentRows,
    severityLabel,
    titleOptions,
    toggleIn,
    vocabOptions,
    WAIT_DAY_OPTIONS,
    waitDaysLabel,
    waitingLabel,
    workerLabel,
} from "@app/work/ui/features/filters/filters";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { SEVERITY_FILTERS, type WorkSearch } from "@app/work/ui/lib/search";
import { stateFace, toneClass, typeFace, type VocabFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, ITEM_TYPES, isOpenState, OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

export interface FilterOptionSpec {
    value: string;
    label: string;
    count?: number;
    icon?: ReactNode;
    /** Drawn in place of the label: a person or a session by the shared name; the label still finds it by typing. */
    face?: ReactNode;
    /** Picked now. */
    on: boolean;
    /** Excluded now (tags only). */
    not?: boolean;
}

export interface FilterFieldSpec {
    id: string;
    label: string;
    /** Several values at once; a pick keeps the menu open. */
    multi: boolean;
    options: FilterOptionSpec[];
    toggle: (value: string) => Partial<WorkSearch>;
    /** Tags: show the items without it. */
    exclude?: (value: string) => Partial<WorkSearch>;
    /** Tags: any of the picked ones, or all of them. */
    mode?: { value: "any" | "all"; set: (mode: "any" | "all") => Partial<WorkSearch> };
}

/** The assignee values the filter always offers; the store's own spellings of them are not listed twice. */
const FIXED_ASSIGNEES: ReadonlySet<string> = new Set(["me", "any", "none"]);

function faceIcon(face: VocabFace | undefined) {
    if (face === undefined) {
        return undefined;
    }

    const Icon = face.icon;
    return <Icon className={cn("size-3.5", toneClass(face.tone))} />;
}

function sameTag(left: string, right: string): boolean {
    return left.toLowerCase() === right.toLowerCase();
}

/** A tag list with the tag added, or taken out when it was there, without case. */
export function toggleTag(list: readonly string[] | undefined, tag: string): string[] | undefined {
    const next = list?.some((entry) => sameTag(entry, tag))
        ? list.filter((entry) => !sameTag(entry, tag))
        : [...(list ?? []), tag];
    return next.length === 0 ? undefined : next;
}

/** The facets read of a page: one project (the key `useFacets` uses), or every project of the page across projects. */
function facetsQuery(project: string, search: WorkSearch) {
    if (project !== "") {
        return workQuery("facets", search.under === undefined ? { project } : { project, root: search.under }, {
            project,
        });
    }

    if (search.under !== undefined) {
        return workQuery("facets", { root: search.under });
    }

    return workQuery(
        "facets",
        search.projects !== undefined && search.projects.length > 0 ? { projects: search.projects } : { all: true }
    );
}

export function useFilterFields(project: string, search: WorkSearch): { specs: FilterFieldSpec[]; underName?: string } {
    // The page across projects names no project; every read below then counts every project it shows.
    const allProjects = project === "";
    const facets = useQuery(facetsQuery(project, search));
    const base = useGridOutline(project, facetBase(search), allProjects);
    const under = useItem(search.under);
    const epics = useQuery({
        ...workQuery("list", {
            project,
            type: ["epic"],
            state: [...OPEN_STATES],
            fields: ["ref", "title"],
            limit: 500,
        }),
        enabled: !allProjects,
    });
    const nodes = base.data?.nodes;
    // Counted from the same rows the list shows, so an option's number is the number of rows its pick shows.
    const counts = useMemo(() => (nodes === undefined ? undefined : facetCounts(nodes, search)), [nodes, search]);

    const states = vocabOptions(ITEM_STATES, counts?.states, (value) => stateFace(value).label, search.state);
    const types = vocabOptions(ITEM_TYPES, counts?.types, (value) => typeFace(value).label, search.type);
    const severities = vocabOptions(
        SEVERITY_FILTERS,
        counts?.severities,
        (value) => severityLabel(SEVERITY_FILTERS.find((entry) => entry === value) ?? "none"),
        search.severity
    );

    const tagRows = counts?.tags ?? (facets.data?.tags ?? []).map((entry) => ({ tag: entry.tag, count: undefined }));
    // Every tag and every person, most used first: the menu's search finds any of them, so no list is cut (W1-17).
    const tagValues = tagRows.map((entry) => ({ value: entry.tag, count: entry.count }));

    for (const tag of [...(search.tag ?? []), ...(search.notTag ?? [])]) {
        if (!tagValues.some((entry) => sameTag(entry.value, tag))) {
            tagValues.push({ value: tag, count: 0 });
        }
    }

    const workerValues = [
        { value: "me", count: undefined as number | undefined },
        { value: "none", count: undefined },
        ...(facets.data?.workers ?? [])
            .filter((entry) => entry.worker !== "me" && entry.worker !== "none")
            .map((entry) => ({ value: entry.worker, count: entry.count as number | undefined })),
    ];
    const forWhom = [...new Set((nodes ?? []).flatMap((node) => (node.for === undefined ? [] : [node.for])))].sort();
    // Across projects the open epics come from the rows already read, with their project, so two of one title differ.
    const parents = allProjects
        ? titleOptions(
              (nodes ?? [])
                  .filter((node) => node.type === "epic" && isOpenState(node.state))
                  .map((node) => ({ ref: node.ref, title: `${node.title} (${node.project})` }))
          )
        : titleOptions(foundItems(epics.data ?? []));
    // Whom items wait for, counted by the store without case; a who in the address stays even with no item left.
    const waits = facets.data?.waiting;
    const waitingValues = Object.entries(waits ?? {})
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({ value, count: count as number | undefined }));

    for (const who of search.waiting ?? []) {
        const word = who.toLowerCase();

        if (word !== "any" && word !== "none" && !waitingValues.some((entry) => sameTag(entry.value, who))) {
            waitingValues.push({ value: who, count: 0 });
        }
    }

    const waitingAny = waits === undefined ? undefined : Object.values(waits).reduce((sum, n) => sum + n, 0);
    // Who should do it, counted by the store without case; me, anyone and nobody lead the list.
    const assignees = facets.data?.assignees;
    const assigneeValues = Object.entries(assignees ?? {})
        .filter(([value]) => !FIXED_ASSIGNEES.has(value.toLowerCase()))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({ value, count: count as number | undefined }));

    for (const who of search.assignee ?? []) {
        if (!FIXED_ASSIGNEES.has(who.toLowerCase()) && !assigneeValues.some((entry) => sameTag(entry.value, who))) {
            assigneeValues.push({ value: who, count: 0 });
        }
    }

    const assignedAny = assignees === undefined ? undefined : Object.values(assignees).reduce((sum, n) => sum + n, 0);

    const specs: FilterFieldSpec[] = [
        {
            id: "state",
            label: "State",
            multi: true,
            options: states.map((option) => ({
                ...option,
                icon: faceIcon(stateFace(option.value)),
                on: search.state?.some((value) => value === option.value) === true,
            })),
            toggle: (value) => {
                const state = ITEM_STATES.find((entry) => entry === value);
                return state === undefined ? {} : { state: toggleIn(search.state, state) };
            },
        },
        {
            id: "type",
            label: "Type",
            multi: true,
            options: types.map((option) => ({
                ...option,
                icon: <LabelIcon kind="type" value={option.value} />,
                on: search.type?.some((value) => value === option.value) === true,
            })),
            toggle: (value) => {
                const type = ITEM_TYPES.find((entry) => entry === value);
                return type === undefined ? {} : { type: toggleIn(search.type, type) };
            },
        },
        {
            id: "severity",
            label: "Severity",
            multi: true,
            options: severities.map((option) => ({
                ...option,
                icon: option.value === "none" ? undefined : <LabelIcon kind="severity" value={option.value} />,
                on: search.severity?.some((value) => value === option.value) === true,
            })),
            toggle: (value) => {
                const severity = SEVERITY_FILTERS.find((entry) => entry === value);
                return severity === undefined ? {} : { severity: toggleIn(search.severity, severity) };
            },
        },
        {
            id: "tag",
            label: "Tag",
            multi: true,
            options: tagValues.map((entry) => ({
                value: entry.value,
                label: entry.value,
                count: entry.count,
                on: search.tag?.some((tag) => sameTag(tag, entry.value)) === true,
                not: search.notTag?.some((tag) => sameTag(tag, entry.value)) === true,
            })),
            toggle: (value) => ({
                tag: toggleTag(search.tag, value),
                notTag: search.notTag?.filter((tag) => !sameTag(tag, value)),
            }),
            exclude: (value) => ({
                notTag: toggleTag(search.notTag, value),
                tag: search.tag?.filter((tag) => !sameTag(tag, value)),
            }),
            mode: {
                value: search.tagMode === "all" ? "all" : "any",
                set: (mode) => ({ tagMode: mode === "all" ? "all" : undefined }),
            },
        },
        {
            id: "worker",
            label: "Worker",
            multi: true,
            options: workerValues.map((entry) => ({
                value: entry.value,
                label: workerLabel(entry.value),
                face: FIXED_ASSIGNEES.has(entry.value) ? undefined : <WorkerName who={entry.value} />,
                count: entry.count,
                on: search.worker?.includes(entry.value) === true,
            })),
            toggle: (value) => ({ worker: toggleIn(search.worker, value) }),
        },
        {
            id: "assignee",
            label: "Assigned to",
            multi: true,
            options: [
                { value: "me", count: undefined as number | undefined },
                { value: "any", count: assignedAny },
                { value: "none", count: undefined },
                ...assigneeValues,
            ].map((entry) => ({
                value: entry.value,
                label: assigneeLabel(entry.value),
                face: FIXED_ASSIGNEES.has(entry.value.toLowerCase()) ? undefined : <WorkerName who={entry.value} />,
                count: entry.count,
                on: search.assignee?.some((value) => sameTag(value, entry.value)) === true,
            })),
            toggle: (value) => ({ assignee: toggleTag(search.assignee, value) }),
        },
        {
            id: "createdBy",
            label: "Created by",
            multi: true,
            options: ["me", "owner", "agent"].map((value) => ({
                value,
                label: creatorLabel(value),
                on: search.createdBy?.includes(value) === true,
            })),
            toggle: (value) => ({ createdBy: toggleIn(search.createdBy, value) }),
        },
        {
            id: "waiting",
            label: "Waiting for",
            multi: true,
            options: [
                { value: "any", count: waitingAny },
                { value: "none", count: undefined as number | undefined },
                ...waitingValues,
            ].map((entry) => ({
                value: entry.value,
                label: waitingLabel(entry.value),
                face: FIXED_ASSIGNEES.has(entry.value.toLowerCase()) ? undefined : <WorkerName who={entry.value} />,
                count: entry.count,
                on: search.waiting?.some((value) => sameTag(value, entry.value)) === true,
            })),
            toggle: (value) => ({ waiting: toggleTag(search.waiting, value) }),
        },
        {
            id: "waitingDays",
            label: "Waiting at least",
            multi: false,
            options: WAIT_DAY_OPTIONS.map((days) => ({
                value: String(days),
                label: waitDaysLabel(days),
                on: search.waitingDays === days,
            })),
            toggle: (value) => {
                const days = Number(value);
                return { waitingDays: search.waitingDays === days ? undefined : days };
            },
        },
        {
            id: "under",
            label: "Parent",
            multi: false,
            options: parents.map((option) => ({ ...option, on: search.under === option.value })),
            toggle: (value) => ({ under: search.under === value ? undefined : value }),
        },
        {
            id: "closed",
            label: "Closed items",
            multi: false,
            options: [
                { value: "shown", label: "Shown", on: search.closed === true },
                { value: "hidden", label: "Hidden", on: search.closed !== true },
            ],
            toggle: (value) => ({ closed: value === "shown" ? true : undefined }),
        },
        {
            id: "snoozed",
            label: "Snoozed items",
            multi: false,
            options: [
                { value: "hidden", label: "Hidden until their day", on: search.snoozed === undefined },
                { value: "show", label: "Shown with the rest", on: search.snoozed === "show" },
                { value: "only", label: "Only the snoozed ones", on: search.snoozed === "only" },
            ],
            toggle: (value) => ({ snoozed: value === "show" || value === "only" ? value : undefined }),
        },
        {
            id: "blocked",
            label: "Blocked",
            multi: false,
            options: [
                { value: "yes", label: "Blocked by an item, an MR, a PR or an ADO item", on: search.blocked === true },
                { value: "no", label: "Not blocked", on: search.blocked === false },
            ],
            toggle: (value) => {
                const wanted = value === "yes";
                return { blocked: search.blocked === wanted ? undefined : wanted };
            },
        },
        {
            id: "ready",
            label: "Ready to start",
            multi: false,
            options: [{ value: "ready", label: "Open, unclaimed, not blocked", on: search.ready === true }],
            toggle: () => ({ ready: search.ready === true ? undefined : true }),
        },
    ];

    if (forWhom.length > 0 || search.for !== undefined) {
        specs.splice(5, 0, {
            id: "for",
            label: "For",
            multi: false,
            options: forWhom.map((value) => ({ value, label: value, on: search.for === value })),
            toggle: (value) => ({ for: search.for === value ? undefined : value }),
        });
    }

    return { specs, underName: under.data?.item.title };
}
