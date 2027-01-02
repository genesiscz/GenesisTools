/**
 * Every setting of the dashboard, with its default. A feature reads and writes its keys here, so no feature edits
 * another feature's file. The theme is not here: `useDashboardTheme("work")` owns it, as in every dashboard.
 *
 * The settings live on the server (`uiGet`/`uiSet` under "web.settings"), so they survive a browser reset and a
 * second surface can share them. localStorage is the fallback while the server has no such method, and the source
 * of the first server write: the store reads the server once at start, and its first write copies what this browser
 * kept. A project may override any setting; `useWorkSettings(project)` reads the global ones with that project's
 * overrides on top.
 */
import { BLOCK_IDS, BLOCKS_DEFAULT } from "@app/work/ui/features/blocks/ids";
import { WORKLOAD_VIEWS } from "@app/work/ui/features/views/workload-model";
import { callWorkLoose, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { CALENDAR_DAY_KINDS, CALENDAR_LIST_SORTS, calendarDayKind } from "@app/work/ui/lib/calendar";
import { connect, WORK_CLIENT_MODE } from "@app/work/ui/lib/connection";
import { LABEL_FILLS, SEVERITY_COLORINGS } from "@app/work/ui/lib/labels";
import { followOtherTabs } from "@app/work/ui/lib/other-tabs";
import { WORK_VIEWS } from "@app/work/ui/lib/search";
import { TIME_DEFAULTS, TIME_TEXTS } from "@app/work/ui/lib/time-tone";
import { SEVERITY_WORDINGS } from "@app/work/ui/lib/vocab";
import { PATH_OPENER_IDS, type PathKind } from "@genesiscz/utils/app-links/path-links";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { createContext, createElement, type ReactNode, useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod/mini";

export const WORK_LOOKS = ["native", "vitrinka"] as const;
export const WORK_DENSITIES = ["compact", "comfortable"] as const;
export const DETAIL_PLACEMENTS = ["drawer", "page", "modal"] as const;
export const ASSIGN_KEY_CHOICES = ["menu", "claim"] as const;
export const STATE_FOLLOW_UPS = ["menu", "dialog"] as const;
export const ROW_FACTS = ["plain", "agents"] as const;
export const CREATE_SURFACES = ["panel", "row"] as const;
export const STATUS_BARS = ["off", "on", "hints"] as const;
export const FILTER_LINES = ["inline", "line"] as const;
/** The levels of the tree below an item that its Children block shows open. */
export const CHILD_LEVELS = [1, 2, 3, "all"] as const;
export type ChildLevels = (typeof CHILD_LEVELS)[number];
/** What a person picks as the app that opens one kind of path: an opener, or "default" for the server's choice. */
export const PATH_LINK_CHOICES = ["default", ...PATH_OPENER_IDS] as const;
export type PathLinkChoice = (typeof PATH_LINK_CHOICES)[number];
const pathLinkChoice = z.catch(z.enum(PATH_LINK_CHOICES), "default");
/** When an item's outside details (the tracker's copy of a paired item) load: on a click, or when the item opens. */
export const PAIRING_OUTSIDE_LOADS = ["click", "open"] as const;
const PATH_LINK_DEFAULTS: Record<PathKind, PathLinkChoice> = {
    note: "default",
    code: "default",
    folder: "default",
    file: "default",
};
export const BOARD_CARD_FIELDS = ["type", "ref", "severity", "worker", "tags", "due", "parent", "progress"] as const;
export const GRID_COLUMNS = [
    "type",
    "ref",
    "title",
    "state",
    "severity",
    "worker",
    "for",
    "assignee",
    "waiting",
    "tags",
    "progress",
    "due",
    "updated",
    "created",
    "start",
    "estimate",
    "hours",
    "stateSince",
    "parent",
    "project",
    "closed",
    "waitingSince",
    "snoozedUntil",
] as const;

// Severity and due are a click away under Columns: few items have one, and the title needs the width.
const DEFAULT_GRID_COLUMNS: (typeof GRID_COLUMNS)[number][] = [
    "type",
    "ref",
    "title",
    "state",
    "worker",
    "tags",
    "progress",
    "updated",
];

const savedViewSchema = z.object({
    name: z.string().check(z.minLength(1)),
    /** Absent: the view works in every project. */
    project: z.optional(z.string()),
    /** The search part of a workspace URL. */
    search: z.string(),
});

const columnSchema = z.object({
    id: z.string().check(z.minLength(1)),
    visible: z.boolean(),
    width: z.optional(z.number().check(z.positive())),
});

const settingsShape = {
    /** The colours of the vitrinka components: the theme's tokens, or vitrinka's own palette. */
    look: z.catch(z.enum(WORK_LOOKS), "native"),
    /** Row height: 32 px or 40 px. */
    density: z.catch(z.enum(WORK_DENSITIES), "compact"),
    /** The view a project opens in when its URL names none. */
    defaultView: z.catch(z.enum(WORK_VIEWS), "tree"),
    /** Where an item's detail opens. */
    detailPlacement: z.catch(z.enum(DETAIL_PLACEMENTS), "page"),
    /** What the A key does: open the worker menu, or claim at once. */
    assignKey: z.catch(z.enum(ASSIGN_KEY_CHOICES), "menu"),
    /** Where the words of a state move are asked: inside the state menu, or in a dialog. */
    stateFollowUp: z.catch(z.enum(STATE_FOLLOW_UPS), "menu"),
    /** What a row shows: the item alone, or also the agent session, the newest pointer and the maker. */
    rowFacts: z.catch(z.enum(ROW_FACTS), "agents"),
    /** What C opens in a list: the create panel, or the add row in the list. */
    createWith: z.catch(z.enum(CREATE_SURFACES), "panel"),
    /** The board columns drawn as narrow rails, by column id. */
    boardFolded: z.catch(z.array(z.string()), ["dropped"]),
    /** The bar at the bottom: off, the last action and the sync state, or those with the next keys. */
    statusBar: z.catch(z.enum(STATUS_BARS), "on"),
    /** The filter chips: in the toolbar, or on their own line while a filter is on. */
    filterLine: z.catch(z.enum(FILTER_LINES), "line"),
    /** The detail's width per host as its grip left it (px). A host with none takes its own default. */
    detailWidth: z.catch(
        z.object({
            drawer: z.optional(z.int().check(z.minimum(240), z.maximum(4000))),
            /** The whole detail on its own page and in the dialog, as their edge grips left it. */
            page: z.catch(z.optional(z.int().check(z.minimum(320), z.maximum(8000))), undefined),
            modal: z.catch(z.optional(z.int().check(z.minimum(320), z.maximum(8000))), undefined),
        }),
        {}
    ),
    /** Escape or a click outside a New item dialog with typed words: close and keep them for the next New, or ask. */
    createClose: z.catch(z.enum(["keep", "ask"]), "keep"),
    /** Show done and dropped items when the URL does not say. */
    showClosed: z.catch(z.boolean(), false),
    /** How many levels of the tree are open at first. */
    treeOpenLevels: z.catch(z.int().check(z.minimum(0), z.maximum(8)), 2),
    /** The Children block of an item: the levels of its tree that show open, and whether closed items are listed. */
    detailChildren: z.catch(
        z.object({
            levels: z.catch(z.literal([...CHILD_LEVELS]), 2),
            closed: z.catch(z.boolean(), true),
        }),
        { levels: 2, closed: true }
    ),
    /** A quiet toast when another session or the CLI changes an item on screen. */
    toastOnRemoteChange: z.catch(z.boolean(), true),
    /** Ask before an item is dropped. */
    confirmDrop: z.catch(z.boolean(), true),
    boardCardFields: z.catch(z.array(z.enum(BOARD_CARD_FIELDS)), [
        "type",
        "ref",
        "severity",
        "worker",
        "parent",
        "progress",
    ]),
    /** The visible grid columns, in order. */
    gridColumns: z.catch(z.array(z.enum(GRID_COLUMNS)), DEFAULT_GRID_COLUMNS),
    savedViews: z.catch(z.array(savedViewSchema), []),
    /** Every grid column in its order, shown or hidden, with the width a person dragged it to. */
    columns: z.catch(
        z.array(columnSchema),
        GRID_COLUMNS.map((id) => ({ id, visible: DEFAULT_GRID_COLUMNS.includes(id) }))
    ),
    /** A view's own columns (M2-32): the tree and the list each may keep a set; a view without one uses `columns`. */
    viewColumns: z.catch(
        z.object({ tree: z.optional(z.array(columnSchema)), list: z.optional(z.array(columnSchema)) }),
        {}
    ),
    /** The tabs All, Active, Waiting, Snoozed and History above a project's list. */
    listTabs: z.catch(z.enum(["on", "off"]), "on"),
    /** A severity in a group head or a board lane: "P1 High", or plain "High". */
    severityWording: z.catch(z.enum(SEVERITY_WORDINGS), "priority"),
    /** The built-in views shown as tabs above the list, in their order (M2-22). */
    quickViews: z.catch(z.array(z.string()), [
        "my-active",
        "spotted",
        "overdue",
        "due-this-week",
        "unassigned",
        "no-severity",
    ]),
    /** The whole days an item may stay in a state before the grid marks it as stale (M3-14). */
    staleDays: z.catch(
        z.object({
            active: z.catch(z.int().check(z.minimum(1), z.maximum(365)), 3),
            fixed: z.catch(z.int().check(z.minimum(1), z.maximum(365)), 7),
            reopened: z.catch(z.int().check(z.minimum(1), z.maximum(365)), 2),
        }),
        { active: 3, fixed: 7, reopened: 2 }
    ),
    /** The sort keys of the grid, first one first; "-due" sorts down. Empty: the manual order. */
    sort: z.catch(z.array(z.string()), []),
    /** At most two levels of grouping ("project", "state", "type", ...). */
    groupBy: z.catch(z.array(z.string()).check(z.maxLength(2)), []),
    /** The projects the all-projects views show; empty means every project. */
    projects: z.catch(z.array(z.string()), []),
    /** Hide an epic or a parent row whose children are on screen anyway. */
    hideContainers: z.catch(z.boolean(), false),
    /** The list shows each row's parents after its title, so rows with the same title differ (W-13). */
    listPath: z.catch(z.boolean(), true),
    /** An epic's start and due follow its children when it has none of its own. */
    deriveEpicDates: z.catch(z.boolean(), false),
    /** The board's own choices: epics and features in the state lanes, empty columns, a limit of items per column. */
    board: z.catch(
        z.object({
            showContainers: z.catch(z.boolean(), false),
            hideEmpty: z.catch(z.boolean(), false),
            /** Column id ("active") to the most items it should hold; a column without one has no limit. */
            wip: z.catch(z.record(z.string(), z.int().check(z.positive())), {}),
        }),
        { showContainers: false, hideEmpty: false, wip: {} }
    ),
    /** The small card of an item (M2-30): Space on a row opens it; a pointer resting on a title opens it after the delay. */
    peek: z.catch(
        z.object({
            hover: z.catch(z.boolean(), true),
            delayMs: z.catch(z.int().check(z.minimum(100), z.maximum(3000)), 600),
        }),
        { hover: true, delayMs: 600 }
    ),
    /** What raises a note in the dashboard. */
    notify: z.catch(z.object({ watched: z.boolean(), mentions: z.boolean() }), { watched: true, mentions: true }),
    /**
     * Your last look (M2-10): where "Mark all as seen" left the journal, kept on the server so every browser shares it,
     * and whether rows changed since then carry a dot.
     */
    changes: z.catch(
        z.object({
            seen: z.catch(z.nullable(z.object({ seq: z.int().check(z.nonnegative()), ts: z.string() })), null),
            mark: z.catch(z.boolean(), true),
        }),
        { seen: null, mark: true }
    ),
    /** What a click on a tag chip in a row or on a card does: filter by the tag (Cmd excludes it) or edit the tags. */
    tagClick: z.catch(z.enum(["filter", "edit"]), "filter"),
    /** Tags of every project that a project hides from its pickers (M3-20); set per project. */
    hiddenTags: z.catch(z.array(z.string()), []),
    /** The projects in the sidebar: their order (the rest follow by name), the hidden ones, and count badges. */
    sidebar: z.catch(
        z.object({
            order: z.catch(z.array(z.string()), []),
            hidden: z.catch(z.array(z.string()), []),
            counts: z.catch(z.boolean(), true),
        }),
        { order: [], hidden: [], counts: true }
    ),
    /** Whether a plain letter (with or without Shift) is a shortcut anywhere on the page (WCAG 2.1.4). */
    letterKeys: z.catch(z.boolean(), true),
    /** The browser tab (M2-29): which count its title starts with, and whether a filter change adds a history entry. */
    tab: z.catch(
        z.object({
            count: z.catch(z.enum(["none", "waits", "open"]), "waits"),
            filterHistory: z.catch(z.enum(["replace", "push"]), "replace"),
        }),
        { count: "waits", filterHistory: "replace" }
    ),
    /** How a time reads and whether it takes a tone (round 4, point 13; lib/time-tone.ts). */
    time: z.catch(
        z.object({
            text: z.catch(z.enum(TIME_TEXTS), TIME_DEFAULTS.text),
            tones: z.catch(z.boolean(), TIME_DEFAULTS.tones),
            soonDays: z.catch(z.int().check(z.minimum(1), z.maximum(60)), TIME_DEFAULTS.soonDays),
            staleDays: z.catch(z.int().check(z.minimum(1), z.maximum(365)), TIME_DEFAULTS.staleDays),
        }),
        { ...TIME_DEFAULTS }
    ),
    /** The labels of types, severities and projects (point 11): the fill a new label takes, and how severities colour. */
    labels: z.catch(
        z.object({
            fill: z.catch(z.enum(LABEL_FILLS), "soft"),
            severityColors: z.catch(z.enum(SEVERITY_COLORINGS), "shared"),
        }),
        { fill: "soft", severityColors: "shared" }
    ),
    /** The calendar (round 4): the day a cell shows items by when the address names none, and the list's order. */
    calendar: z.catch(
        z.object({
            // A saved "updated" (the word before round 4) reads as "changed", so the choice survives the rename.
            showBy: z.catch(
                z.pipe(
                    z.transform((value) => calendarDayKind(value) ?? value),
                    z.enum(CALENDAR_DAY_KINDS)
                ),
                "due"
            ),
            listSort: z.catch(z.enum(CALENDAR_LIST_SORTS), "updated"),
        }),
        { showBy: "due", listSort: "updated" }
    ),
    /**
     * The notes of an item's activity (proofs, reasons of a close, comments): links for their bare references, and the
     * note of a close also under the Comments filter, where it counts.
     */
    texts: z.catch(
        z.object({
            linkRefs: z.catch(z.boolean(), true),
            closeNotesInComments: z.catch(z.boolean(), true),
        }),
        { linkRefs: true, closeNotesInComments: true }
    ),
    /**
     * The building blocks (round 4): the ones each screen shows, in order (the overview, a project page's band above
     * its list, the search page before a query), whether the project band is open, and the rows of each before "Show all".
     */
    blocks: z.catch(
        z.object({
            overview: z.catch(z.array(z.enum(BLOCK_IDS)), [...BLOCKS_DEFAULT.overview]),
            project: z.catch(z.array(z.enum(BLOCK_IDS)), [...BLOCKS_DEFAULT.project]),
            projectOpen: z.catch(z.boolean(), false),
            search: z.catch(z.array(z.enum(BLOCK_IDS)), [...BLOCKS_DEFAULT.search]),
            rows: z.catch(z.int().check(z.minimum(3), z.maximum(20)), 5),
        }),
        {
            overview: [...BLOCKS_DEFAULT.overview],
            project: [...BLOCKS_DEFAULT.project],
            projectOpen: false,
            search: [...BLOCKS_DEFAULT.search],
            rows: 5,
        }
    ),
    /** The workload page (round 4): the view it opens with when its address names none. */
    workload: z.catch(z.object({ view: z.catch(z.enum(WORKLOAD_VIEWS), "hours") }), { view: "hours" }),
    /**
     * A row's time in an item's activity and on the Activity page: its day and time, the time alone under the day's
     * heading, or for today's rows how long ago (the other rows their day and time).
     */
    activityTime: z.catch(z.enum(["dayTime", "time", "relative"]), "dayTime"),
    /** Where the two columns of an item on its page and in the dialog meet: the side column's width as its grip left it. */
    detailAside: z.catch(
        z.object({
            page: z.catch(z.optional(z.int().check(z.minimum(160), z.maximum(4000))), undefined),
            modal: z.catch(z.optional(z.int().check(z.minimum(160), z.maximum(4000))), undefined),
        }),
        {}
    ),
    /**
     * Links to things of this Mac. `paths`: the app that opens each kind of path (a note, source, a folder, another
     * file) from a link in a text, an attachment or a field; "default" takes the server's choice (`tools work openers`).
     */
    links: z.catch(
        z.object({
            paths: z.catch(
                z.object({ note: pathLinkChoice, code: pathLinkChoice, folder: pathLinkChoice, file: pathLinkChoice }),
                { ...PATH_LINK_DEFAULTS }
            ),
        }),
        { paths: { ...PATH_LINK_DEFAULTS } }
    ),
    /** People and workers (work UX round 4): how recent an agent session must be for the pickers to offer it. */
    people: z.catch(
        z.object({
            sessionHours: z.catch(z.int().check(z.minimum(1), z.maximum(720)), 24),
            /** What the Workers page shows when its address names no filter: every worker, or the live ones. */
            workersShow: z.catch(z.enum(["all", "live"]), "all"),
        }),
        { sessionHours: 24, workersShow: "all" }
    ),
    /** The outside details of a paired item (its tracker's copy): read on a click, or as soon as the item opens. */
    pairings: z.catch(z.object({ outside: z.catch(z.enum(PAIRING_OUTSIDE_LOADS), "click") }), { outside: "click" }),
};

const settingsSchema = z.object(settingsShape);
const overridesSchema = z.partial(z.object(settingsShape));

export type WebSettings = z.output<typeof settingsSchema>;
/** The older name of WebSettings. */
export type WorkUiSettings = WebSettings;
export type SavedView = z.output<typeof savedViewSchema>;
export type WorkColumn = z.output<typeof columnSchema>;

/** One line per setting, for the Settings page. */
export const WORK_SETTING_DETAILS: Record<keyof WebSettings, string> = {
    look: "The colours of the components: the theme's own, or Vitrinka's palette.",
    density: "Row height in the lists: compact (32 px) or comfortable (40 px).",
    defaultView: "The view a project opens in when its address names none.",
    detailPlacement: "Where an item opens: beside the list, on its own page, or over the list.",
    assignKey: "What the A key does: open the worker menu with Me first, or claim the item at once.",
    stateFollowUp: "Where a state change asks for its proof or reason: inside the state menu, or in a dialog.",
    rowFacts:
        "What a list row shows: the item alone, or also the agent session, its newest commit or PR and who spotted it.",
    createWith: "What C opens in a list: the create panel, or the add row inside the list.",
    boardFolded: "The board columns drawn as narrow rails with a name and a count.",
    statusBar: "The bar at the bottom: off, the last action and the sync state, or those with the next keys.",
    filterLine: "Where the filter chips sit: in the toolbar, or on their own line while a filter is on.",
    detailWidth:
        "The width of the side panel, as its grip on the left edge left it (30rem or 42% of the window before the first drag), and of an item on its own page and in the dialog, as their edge grips left it.",
    createClose:
        "What Escape or a click outside does to a New item dialog with typed words: close it and keep the words for the next New, or ask first. Cancel always throws them away.",
    showClosed: "Show done and dropped items when the address does not say.",
    treeOpenLevels: "How many levels of the tree are open when a project opens.",
    detailChildren:
        "The Children block of an item: how many levels of the tree below it show open, and whether done and dropped items are listed. The block's own Levels and Open only change the same setting.",
    toastOnRemoteChange: "A short note when another session or the CLI changes an item on screen.",
    confirmDrop: "Ask for a reason before an item is dropped.",
    boardCardFields: "The fields a board card shows.",
    gridColumns: "The shown grid columns, in order (kept beside columns for older readers).",
    savedViews: "Your saved filters and views.",
    columns: "Every grid column with its order, whether it shows, and its width.",
    viewColumns:
        "The tree and the list can each keep their own columns; a view without its own set uses the shared one.",
    listTabs: "The tabs All, Active, Waiting, Snoozed and History above a project's list.",
    severityWording: "A severity where the list or the board is split by it: with its priority code, or plain.",
    quickViews: "The built-in views listed first in the Views menu of the toolbar, in this order.",
    staleDays: "How many days an item may stay active, fixed or reopened before the grid marks it as stale.",
    sort: "How the grid sorts; empty keeps the manual order.",
    groupBy: "Up to two levels of grouping in the grid.",
    projects: "The projects the all-projects views show; none picked shows every project.",
    hideContainers: "Hide parent rows whose children are on screen anyway.",
    listPath:
        "The list shows where each row hangs (its parents' titles) after its title, so rows with the same title differ.",
    deriveEpicDates: "An epic without its own dates takes the earliest start and latest due of its children.",
    board: "The board: epics and features in the lanes (hidden at first), empty columns, a limit per column.",
    notify: "Notes for changes to items you watch, and for mentions of you.",
    peek: "A small card of an item: Space on a row opens it, and a pointer resting on a title opens it after the delay when hover is on.",
    changes: "Your last look, shared by every browser, and a dot on rows changed since then.",
    tagClick:
        "A click on a tag chip in a row or on a card filters by the tag (Cmd-click hides it), or opens the tag editor.",
    hiddenTags: "Tags of every project that this project hides from its tag pickers.",
    sidebar: "The order of the projects in the sidebar, the hidden ones, and their open counts.",
    tab: "The count at the start of the tab title, and whether a filter change adds a Back step.",
    time: "How a time reads (as fits, relative, or a date), and its colour: a due day overdue, today or soon, a late start, a stale change or wait.",
    labels: "The background a type, severity or project label takes until you give it its own below: none, an outline, a tint or a solid fill.",
    calendar:
        "The calendar: the day a cell shows items by when the address names none, and the order of the list of items without a due or start day beside it.",
    texts: "Links for the bare references in proofs and comments (!12, #12, a commit, File.ts:12) that the server resolves, and the note of a close under the Comments filter of an item's activity.",
    blocks: "The lists the overview, a project page's At a glance band (off until the Display menu of the toolbar turns it on) and the search page show, in their order, and how many rows each list shows before Show all. Hiding Recent searches also stops keeping them.",
    workload: "The view the workload page opens with: hours per week, items per person, not estimated or not planned.",
    activityTime:
        "A row of an item's activity and of the Activity page shows its day and time (9. 12. 17:48), the time alone under a day's heading, or for today's rows how long ago (54 min ago). The exact time is on hover in each.",
    detailAside:
        "Where the two columns of an item on its own page and in the dialog meet, as the grip between them left it; the side column is 20rem before the first drag.",
    links: "The app that opens a path of this Mac from a link in a text, an attachment or a field: one choice for notes, source files, folders and other files. Default takes the server's choice.",
    people: "Which agent sessions the person pickers offer (the ones active in the last hours, live ones first), and what the Workers page opens with.",
    pairings:
        "When an open item reads its tracker's copy (the outside details): on a click, or as soon as the item opens. Each read asks the tracker.",
    letterKeys: "Shortcuts of one letter or sign, such as C for a new item. Off leaves those with Cmd or Ctrl.",
};

export function parseSettings(raw: unknown): WebSettings {
    return settingsSchema.parse(typeof raw === "object" && raw !== null ? raw : {});
}

export const WORK_SETTINGS_DEFAULTS: WebSettings = parseSettings({});

/** The saved shape under "web.settings". A reader accepts every older v. */
export interface WebSettingsDoc {
    /** 2: the move of a stored "drawer" to "page" has run (see {@link movedToPage}); a later choice stays. */
    v: 2;
    global: WebSettings;
    projects: Record<string, Partial<WebSettings>>;
}

export const WEB_SETTINGS_KEY = "web.settings";
/** The localStorage key of the whole document. */
export const LOCAL_DOC_KEY = "gt-work-web-settings";
/** The localStorage key of the flat global settings an older build kept. */
export const LEGACY_LOCAL_KEY = "gt-work-ui-settings";

function cleanOverrides(raw: unknown): Partial<WebSettings> {
    const parsed = overridesSchema.safeParse(typeof raw === "object" && raw !== null ? raw : {});

    if (!parsed.success) {
        return {};
    }

    return Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
}

/**
 * A v1 document holds every key, so its "drawer" is mostly the old default and would keep the new default "page" from
 * ever arriving. It moves once: the result is v2, so a drawer picked after that stays. Project and personal overrides
 * hold only what a person chose, so they stay.
 */
function movedToPage(global: WebSettings): WebSettings {
    return global.detailPlacement === "drawer" ? { ...global, detailPlacement: "page" } : global;
}

/** Reads any saved form: the document, or the flat settings of an older build (they become the global ones). */
export function parseSettingsDoc(raw: unknown): WebSettingsDoc {
    if (typeof raw !== "object" || raw === null) {
        return { v: 2, global: WORK_SETTINGS_DEFAULTS, projects: {} };
    }

    if (!("global" in raw)) {
        return { v: 2, global: movedToPage(parseSettings(raw)), projects: {} };
    }

    const projects = "projects" in raw && typeof raw.projects === "object" && raw.projects !== null ? raw.projects : {};
    const migrated = "v" in raw && typeof raw.v === "number" && raw.v >= 2;
    const global = parseSettings(raw.global);

    return {
        v: 2,
        global: migrated ? global : movedToPage(global),
        projects: Object.fromEntries(Object.entries(projects).map(([name, value]) => [name, cleanOverrides(value)])),
    };
}

/**
 * The saved shape of a person's own settings under "web.settings" (`myGet`/`mySet`, a store with people). It holds
 * overrides only: a key the person never set falls through to the store's settings.
 */
export interface MineSettingsDoc {
    v: 1;
    global: Partial<WebSettings>;
    projects: Record<string, Partial<WebSettings>>;
}

/** The two documents the settings of a page come from; `mine` is null in a store without people. */
export interface SettingsDocs {
    store: WebSettingsDoc;
    mine: MineSettingsDoc | null;
}

/** Reads a person's document; a flat object counts as the person's global overrides. */
export function parseMineDoc(raw: unknown): MineSettingsDoc {
    if (typeof raw !== "object" || raw === null) {
        return { v: 1, global: {}, projects: {} };
    }

    if (!("global" in raw)) {
        return { v: 1, global: cleanOverrides(raw), projects: {} };
    }

    const projects = "projects" in raw && typeof raw.projects === "object" && raw.projects !== null ? raw.projects : {};

    return {
        v: 1,
        global: cleanOverrides(raw.global),
        projects: Object.fromEntries(Object.entries(projects).map(([name, value]) => [name, cleanOverrides(value)])),
    };
}

function isSettingsDocs(docs: SettingsDocs | WebSettingsDoc): docs is SettingsDocs {
    return "store" in docs;
}

/**
 * The settings of one project, in four layers, each key of a later layer over the earlier ones: the store's global
 * settings, the store's part for the project, the person's global settings, the person's part for the project. With
 * `mine: null` (or a bare store document, the form of the callers written before people) it is the store alone.
 */
export function settingsFor(docs: SettingsDocs | WebSettingsDoc, project?: string): WebSettings {
    const { store, mine } = isSettingsDocs(docs) ? docs : { store: docs, mine: null };
    const storeProject = project === undefined ? undefined : store.projects[project];
    const mineProject = project === undefined ? undefined : mine?.projects[project];

    if (storeProject === undefined && mine === null) {
        return store.global;
    }

    return { ...store.global, ...storeProject, ...mine?.global, ...mineProject };
}

export type SettingsScope = "global" | "project";
export type SettingsLayer = "mine" | "store";

/** Where a change lands: the global settings, or the overrides of one project. */
export interface SettingsTarget {
    scope: SettingsScope;
    project?: string;
}

/**
 * The person's document with a change. A function patch runs on the settings the person sees (`store`, the store's
 * document, under their own), so a nested field keeps the siblings they see.
 */
export function patchMine(
    mine: MineSettingsDoc,
    patch: SettingsPatch,
    target: SettingsTarget & { store?: WebSettingsDoc }
): MineSettingsDoc {
    const { scope, project, store = parseSettingsDoc(undefined) } = target;
    const projectScope = scope === "project" && project !== undefined;
    const fields =
        typeof patch === "function" ? patch(settingsFor({ store, mine }, projectScope ? project : undefined)) : patch;

    // As in the store's document: a key patched to undefined is no override any more.
    const merged = (current: Partial<WebSettings> | undefined): Partial<WebSettings> =>
        Object.fromEntries(Object.entries({ ...current, ...fields }).filter(([, value]) => value !== undefined));

    if (projectScope) {
        const overrides = merged(mine.projects[project]);
        const { [project]: _, ...others } = mine.projects;
        const projects = Object.keys(overrides).length === 0 ? others : { ...others, [project]: overrides };
        return { ...mine, projects };
    }

    return { ...mine, global: merged(mine.global) };
}

/**
 * The document a change with no named layer lands in: the person's own in a store with people, else the store's. A
 * write, its undo and "follow again" all read it, so each acts on what it writes.
 */
export function writeLayerOf({ doc, mine }: Pick<WorkSettingsState, "doc" | "mine">): WebSettingsDoc | MineSettingsDoc {
    return mine ?? doc;
}

/**
 * A change of the settings: the fields to set, or a function of the settings it lands on. The function form is for a
 * field inside a nested setting (`detailChildren.levels`): a write that meets a newer document (another tab wrote
 * first) runs it again on that document, so the other tab's change of a sibling field stays.
 */
export type SettingsPatch = Partial<WebSettings> | ((current: WebSettings) => Partial<WebSettings>);

export function patchDoc(
    doc: WebSettingsDoc,
    patch: SettingsPatch,
    scope: SettingsScope,
    project?: string
): WebSettingsDoc {
    const fields =
        typeof patch === "function"
            ? patch(scope === "project" && project !== undefined ? settingsFor(doc, project) : doc.global)
            : patch;

    if (scope === "project" && project !== undefined) {
        // A key patched to undefined is no override any more; a project with none leaves the document.
        const overrides = Object.fromEntries(
            Object.entries({ ...doc.projects[project], ...fields }).filter(([, value]) => value !== undefined)
        );
        const { [project]: _, ...others } = doc.projects;
        const projects = Object.keys(overrides).length === 0 ? others : { ...others, [project]: overrides };
        return { ...doc, projects };
    }

    return { ...doc, global: parseSettings({ ...doc.global, ...fields }) };
}

/**
 * The patch that makes a project follow the settings for every project again: each own key of the layer written to is
 * removed, never copied, so a later global change reaches it. In a store with people that layer is the person's; the
 * store's own override of the project is everybody's and stays.
 */
export function followGlobalPatch(own: Partial<WebSettings>): Partial<WebSettings> {
    return Object.fromEntries(Object.keys(own).map((key) => [key, undefined]));
}

export interface SettingsStorage {
    read(key: string): string | null;
    write(key: string, value: string): void;
}

type CallLoose = (method: string, params: Record<string, unknown>) => Promise<Reply<unknown>>;

export interface WorkSettingsState {
    doc: WebSettingsDoc;
    /** The signed-in person's own settings (read-only here); null in a store without people and until read. */
    mine: MineSettingsDoc | null;
    /** "local" until the server answered, and for good when it has no uiGet method. */
    source: "local" | "server";
}

export interface WorkSettingsStore {
    get(): WorkSettingsState;
    subscribe(listener: () => void): () => void;
    /** Reads the server once; later calls return the same promise. A read that failed is read again by the next call. */
    start(): Promise<void>;
    /**
     * Writes a change. False when the server did not take it; this browser keeps a store change either way. `layer`
     * "mine" writes the signed-in person's own document (`mySet`), "store" the shared one (`uiSet`). Default: "mine" in
     * a store with people (a member never changes the others' settings by accident), else "store". In a store with
     * people whose own document could not be read, a change with no layer is refused, never sent to the shared one.
     */
    update(patch: SettingsPatch, target: SettingsTarget & { layer?: SettingsLayer }): Promise<boolean>;
    /**
     * A change computed from what is stored now, not from this tab's copy: reads the server (else this browser's
     * storage), hands `change` the layer a change lands in, and writes its answer with the revision just read. A
     * write that meets a newer one reads again. `change` answers undefined when there is nothing to write. Throws when
     * the server could not be read or did not take the write.
     */
    revise(change: (stored: WebSettingsDoc | MineSettingsDoc) => unknown): Promise<void>;
    /**
     * Forgets the signed-in person (a sign-out, another person in this tab): their document, its revision and their
     * queued changes. The next `start()` reads the new person's document.
     */
    reset(): void;
    /** Takes a document another tab of this browser wrote (W3-8). Nothing is written back. */
    adopt(doc: WebSettingsDoc): void;
}

const uiGetReply = z.object({
    values: z.record(z.string(), z.nullable(z.object({ value: z.unknown(), rev: z.number() }))),
});
const uiSetReply = z.object({ rev: z.number() });

function isRevConflict(reply: Reply<unknown>): boolean {
    return !reply.ok && reply.diagnostics.some((diagnostic) => diagnostic.code === "REV_CONFLICT");
}

function readLocal(storage: SettingsStorage): WebSettingsDoc {
    for (const key of [LOCAL_DOC_KEY, LEGACY_LOCAL_KEY]) {
        try {
            const raw = storage.read(key);

            if (raw !== null && raw !== "") {
                return parseSettingsDoc(SafeJSON.parse(raw));
            }
        } catch (error) {
            console.debug("[work] unreadable local settings under", key, error);
        }
    }

    return parseSettingsDoc(undefined);
}

interface SettingsChange extends SettingsTarget {
    patch: SettingsPatch;
}

/** How often `revise` reads again after a write that met a newer one. */
const REVISE_ATTEMPTS = 3;

export function createWorkSettingsStore(options: {
    call: CallLoose;
    storage: SettingsStorage;
    onChange?: (docs: SettingsDocs) => void;
    /** True when the server has people, so `myGet` can answer; absent: never ask (the loopback dashboard). */
    hasPeople?: () => Promise<boolean>;
}): WorkSettingsStore {
    let state: WorkSettingsState = { doc: readLocal(options.storage), mine: null, source: "local" };
    /** The server's revision of "web.settings"; undefined while the server has none. */
    let rev: number | undefined;
    /** The server's revision of the person's "web.settings"; undefined while the person has none. */
    let mineRev: number | undefined;
    let started: Promise<void> | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    /** The last read of the server failed, so nothing can be written to it. */
    let unread = false;
    /** The changes whose write has not ended: they go on top of every document that replaces ours meanwhile. */
    let pending: SettingsChange[] = [];
    /** The same for the person's own document: a write that meets a newer one puts every one of them on top. */
    let pendingMine: SettingsChange[] = [];
    /** True when the server has people, false when it has none; undefined until a read told. */
    let people: boolean | undefined;
    /** Raised by `reset()`: a read or a write begun for the person before it is dropped. */
    let person = 0;
    const listeners = new Set<() => void>();

    const replay = (base: WebSettingsDoc): WebSettingsDoc =>
        pending.reduce((doc, change) => patchDoc(doc, change.patch, change.scope, change.project), base);
    const replayMine = (base: MineSettingsDoc): MineSettingsDoc =>
        pendingMine.reduce((doc, change) => patchMine(doc, change.patch, { ...change, store: state.doc }), base);

    const set = (next: WorkSettingsState): void => {
        state = next;
        options.onChange?.({ store: next.doc, mine: next.mine });

        for (const listener of listeners) {
            listener();
        }
    };

    const keepLocal = (doc: WebSettingsDoc): void => {
        try {
            options.storage.write(LOCAL_DOC_KEY, SafeJSON.stringify(doc));
        } catch (error) {
            console.debug("[work] local settings not kept", error);
        }
    };

    /** The server's document and revision; undefined when the server has no uiGet method. */
    const readServer = async (): Promise<{ doc?: WebSettingsDoc; rev?: number } | undefined> => {
        let reply: Reply<unknown>;

        try {
            reply = await options.call("uiGet", { keys: [WEB_SETTINGS_KEY] });
        } catch (error) {
            if (isMissingMethod(error)) {
                return undefined;
            }

            throw error;
        }

        const found = uiGetReply.parse(unwrapWork("uiGet", reply)).values[WEB_SETTINGS_KEY];
        return found ? { doc: parseSettingsDoc(found.value), rev: found.rev } : {};
    };

    /** The person's own document; null when the server has no people. Throws when the server did not answer for them. */
    const readMine = async (): Promise<MineSettingsDoc | null> => {
        people = options.hasPeople === undefined ? false : await options.hasPeople();

        if (!people) {
            return null;
        }

        const reply = await options.call("myGet", { keys: [WEB_SETTINGS_KEY] });

        if (!reply.ok) {
            throw new Error(`myGet refused: ${reply.diagnostics.map((diagnostic) => diagnostic.code).join(", ")}`);
        }

        const found = uiGetReply.parse(reply.data).values[WEB_SETTINGS_KEY];
        mineRev = found?.rev;
        return parseMineDoc(found?.value);
    };

    /** Sends the person's document as it is now, so a change queued after this one rides along. */
    const writeMine = async (mine: MineSettingsDoc) => {
        const send = (value: MineSettingsDoc) =>
            options.call("mySet", {
                key: WEB_SETTINGS_KEY,
                value,
                ...(mineRev === undefined ? {} : { ifRev: mineRev }),
            });
        let reply = await send(mine);

        if (isRevConflict(reply)) {
            // Another tab of this person wrote first: put every unsaved change on top of what the server holds now, once.
            const fresh = (await readMine()) ?? mine;
            const merged = replayMine(fresh);
            set({ ...state, mine: merged });
            reply = await send(merged);
        }

        mineRev = uiSetReply.parse(unwrapWork("mySet", reply)).rev;
    };

    const writeServer = async (doc: WebSettingsDoc) => {
        // Revision 0 says the key was read as absent, so a second tab's first write is a conflict, not an overwrite.
        const send = (value: WebSettingsDoc) =>
            options.call("uiSet", { key: WEB_SETTINGS_KEY, value, ifRev: rev ?? 0 });
        let reply = await send(doc);

        if (isRevConflict(reply)) {
            // Another tab wrote first: put the unsaved changes on top of what the server holds now, once.
            const fresh = await readServer();
            rev = fresh?.rev;
            const merged = replay(fresh?.doc ?? doc);
            set({ ...state, doc: merged });
            keepLocal(merged);
            reply = await send(merged);
        }

        rev = uiSetReply.parse(unwrapWork("uiSet", reply)).rev;
    };

    /** The layer whose new value the running revision put on the page before the server took it. */
    let proposed: "mine" | "shared" | undefined;

    /**
     * The server did not take a revision: the page shows what is stored again, with the edits that still wait on top.
     * When that read fails too, it shows what it showed before the revision.
     */
    const restore = async (layer: "mine" | "shared", before: WorkSettingsState, asked: number): Promise<void> => {
        let { doc, mine } = before;

        try {
            if (layer === "mine") {
                mine = (await readMine()) ?? mine;
            } else {
                const server = await readServer();
                rev = server?.rev;
                doc = server?.doc ?? doc;
            }
        } catch (error) {
            console.debug("[work] the stored settings could not be read after a refused revision", error);
        }

        if (asked !== person) {
            return;
        }

        if (layer === "mine") {
            set({ ...state, mine: mine === null ? null : replayMine(mine) });
            return;
        }

        const kept = replay(doc);
        set({ ...state, doc: kept });
        keepLocal(kept);
    };

    /** One read and write of `revise`; false when a newer write came in between. */
    const reviseOnce = async (
        change: (stored: WebSettingsDoc | MineSettingsDoc) => unknown,
        asked: number
    ): Promise<boolean> => {
        if (asked !== person) {
            return true;
        }

        const mine = await readMine();

        if (mine !== null) {
            if (asked !== person) {
                return true;
            }

            const stored = replayMine(mine);
            const next = change(stored);

            if (next === undefined) {
                set({ ...state, mine: stored });
                return true;
            }

            const value = parseMineDoc(next);
            proposed = "mine";
            set({ ...state, mine: value });
            const reply = await options.call("mySet", {
                key: WEB_SETTINGS_KEY,
                value,
                ...(mineRev === undefined ? {} : { ifRev: mineRev }),
            });

            if (isRevConflict(reply)) {
                return false;
            }

            mineRev = uiSetReply.parse(unwrapWork("mySet", reply)).rev;
            return true;
        }

        const server = await readServer();

        if (asked !== person) {
            return true;
        }

        rev = server?.rev;
        const stored = server?.doc === undefined ? readLocal(options.storage) : replay(server.doc);
        const next = change(stored);
        const doc = next === undefined ? stored : parseSettingsDoc(next);
        // A server with no settings methods keeps the value here, so there is nothing to take back.
        proposed = next === undefined || server === undefined ? undefined : "shared";
        set({ ...state, doc, source: server === undefined ? state.source : "server" });
        keepLocal(doc);

        if (next === undefined || server === undefined) {
            return true;
        }

        const reply = await options.call("uiSet", { key: WEB_SETTINGS_KEY, value: doc, ifRev: rev ?? 0 });

        if (isRevConflict(reply)) {
            return false;
        }

        rev = uiSetReply.parse(unwrapWork("uiSet", reply)).rev;
        return true;
    };

    const store: WorkSettingsStore = {
        get: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        start() {
            if (started !== undefined) {
                return started;
            }

            const asked = person;
            const reading = Promise.all([
                readServer(),
                readMine().then(
                    (doc) => ({ doc, read: true }),
                    (error: unknown) => {
                        console.debug("[work] the person's own settings could not be read", error);
                        return { doc: null, read: false };
                    }
                ),
            ]).then(
                ([server, { doc: mineDoc, read }]) => {
                    if (asked !== person) {
                        // The person changed while this read ran: its answer was the one who left.
                        return;
                    }

                    unread = false;

                    if (!read) {
                        // A store with people whose person was not read: the next call reads again.
                        started = undefined;
                    }

                    if (server === undefined) {
                        if (mineDoc !== null) {
                            set({ ...state, mine: mineDoc });
                        }

                        return;
                    }

                    rev = server.rev;
                    // An empty server keeps this browser's values; the first write copies them up.
                    // A change made while the read ran goes on top of the server's values.
                    const doc = server.doc === undefined ? state.doc : replay(server.doc);
                    set({ doc, mine: mineDoc, source: "server" });

                    if (server.doc !== undefined) {
                        keepLocal(doc);
                    }
                },
                (error: unknown) => {
                    console.debug("[work] the server settings could not be read; local ones stay", error);

                    if (asked !== person) {
                        return;
                    }

                    // The next call reads again.
                    unread = true;
                    started = undefined;
                }
            );
            started = reading;
            return reading;
        },
        reset() {
            person += 1;
            started = undefined;
            mineRev = undefined;
            pendingMine = [];
            people = undefined;
            set({ ...state, mine: null });
        },
        revise(change) {
            // Taken before the wait in the queue: a change asked by one person never lands in the next one's settings.
            const asked = person;
            const revised = writes.then(async () => {
                const before = state;
                proposed = undefined;

                try {
                    for (let attempt = 0; attempt < REVISE_ATTEMPTS; attempt += 1) {
                        if (await reviseOnce(change, asked)) {
                            return;
                        }
                    }

                    throw new Error("The settings kept changing elsewhere; nothing was written.");
                } catch (error) {
                    if (proposed !== undefined && asked === person) {
                        await restore(proposed, before, asked);
                    }

                    throw error;
                }
            });
            writes = revised.catch((error: unknown) => {
                console.debug("[work] the settings were not revised", error);
            });
            return revised;
        },
        adopt(doc) {
            const next = replay(doc);

            if (SafeJSON.stringify(next) === SafeJSON.stringify(state.doc)) {
                return;
            }

            set({ ...state, doc: next });
        },
        update(patch, target) {
            const { scope, project, layer } = target;
            // false: the store has no people; undefined: not known yet.
            const known = options.hasPeople === undefined ? false : people;
            const wanted =
                layer ?? (state.mine !== null || known === true ? "mine" : known === false ? "store" : undefined);

            if (wanted === undefined || (wanted === "mine" && state.mine === null)) {
                // Not known yet whether this store has people, or the person's document is unread: read first, so a
                // member's change never lands in the shared document because one read failed.
                return store.start().then(() => {
                    if (options.hasPeople === undefined || people === false) {
                        return store.update(patch, { scope, project, layer: "store" });
                    }

                    if (state.mine === null) {
                        console.debug("[work] the person's own settings are unread; the change was not saved");
                        return false;
                    }

                    return store.update(patch, { scope, project, layer: layer ?? "mine" });
                });
            }

            if (wanted === "mine" && state.mine !== null) {
                const change: SettingsChange = { patch, scope, project };
                pendingMine.push(change);
                set({ ...state, mine: patchMine(state.mine, patch, { scope, project, store: state.doc }) });
                const asked = person;
                const saved = writes
                    .then(async () => {
                        if (asked !== person || state.mine === null) {
                            // The person changed before this write ran: the change was theirs, not the new person's.
                            return false;
                        }

                        await writeMine(state.mine);
                        return true;
                    })
                    .catch((error: unknown) => {
                        console.debug("[work] the person's settings were not saved", error);
                        return false;
                    })
                    .finally(() => {
                        pendingMine = pendingMine.filter((entry) => entry !== change);
                    });
                writes = saved;
                return saved;
            }

            const change: SettingsChange = { patch, scope, project };
            pending.push(change);
            const doc = patchDoc(state.doc, patch, scope, project);
            set({ ...state, doc });
            keepLocal(doc);

            // One write at a time, in order, so each one carries the revision the one before it made.
            const written = writes
                .then(() => store.start())
                .then(async () => {
                    if (state.source !== "server") {
                        // A server with no settings methods keeps nothing: this browser is the place then.
                        return !unread;
                    }

                    await writeServer(state.doc);
                    return true;
                })
                .catch((error: unknown) => {
                    console.debug("[work] the settings were kept in this browser only", error);
                    return false;
                })
                .finally(() => {
                    pending = pending.filter((entry) => entry !== change);
                });
            writes = written;
            return written;
        },
    };

    return store;
}

const browserStorage: SettingsStorage = {
    read: (key) => (typeof localStorage === "undefined" ? null : localStorage.getItem(key)),
    write: (key, value) => {
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(key, value);
        }
    },
};

function applyDocument(docs: SettingsDocs, project?: string): void {
    if (typeof document === "undefined") {
        return;
    }

    const settings = settingsFor(docs, project);
    document.documentElement.dataset.look = settings.look;
    document.documentElement.dataset.density = settings.density;
}

/** What a storage event of the tab says: the key another tab wrote, and its new text. */
export interface StoredChange {
    key: string | null;
    newValue: string | null;
}

/**
 * Another tab saved its settings: this one shows them at once. Its next write finds the newer revision on the server
 * and puts its change on top of it. Another key, a removed key and unreadable text change nothing.
 */
export function adoptStoredChange(store: Pick<WorkSettingsStore, "adopt">, change: StoredChange): void {
    if (change.key !== LOCAL_DOC_KEY || change.newValue === null) {
        return;
    }

    try {
        store.adopt(parseSettingsDoc(SafeJSON.parse(change.newValue, { strict: true })));
    } catch (error) {
        console.debug("[work] settings from another tab could not be read", error);
    }
}

let shared: WorkSettingsStore | undefined;

/** The person of this tab changed (a sign-out, a join): the tab's settings store forgets the one who left. */
export function resetWorkSettings(): void {
    shared?.reset();
}

/**
 * The tab's one settings store. Its storage listener is added with the store, once: every component that reads a
 * setting asks for the store on each render, and a listener per ask made one saved setting redraw the page once per
 * listener, each redraw adding more (a column width saved in one tab hung every other open tab).
 */
export function workSettingsStore(): WorkSettingsStore {
    if (shared !== undefined) {
        return shared;
    }

    const store = createWorkSettingsStore({
        call: (method, params) => callWorkLoose(method, params),
        storage: browserStorage,
        onChange: (docs) => applyDocument(docs),
        hasPeople: async () => import.meta.env.MODE === WORK_CLIENT_MODE && (await connect()).entry === "people",
    });
    shared = store;

    // The tab's one storage listener (`lib/other-tabs`) hands this store what another tab saves; a hidden tab gets it
    // when it shows again.
    followOtherTabs(LOCAL_DOC_KEY, (newValue) => adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue }));

    return store;
}

export type SettingsWriter = (patch: SettingsPatch, scope?: SettingsScope) => void;

/**
 * The settings of a project (or the global ones), and the writer. It reads as a pair, `[settings, set]`, and as an
 * object, `{ settings, updateSettings }`, for the views written before the pair. The writer's scope defaults to
 * "global"; "project" writes an override of the project the hook was given.
 */
export type WorkSettingsHandle = [WebSettings, SettingsWriter] & {
    settings: WebSettings;
    updateSettings: (patch: SettingsPatch) => void;
    /** "server" once the server answered with its uiGet. */
    source: WorkSettingsState["source"];
};

export function useWorkSettings(project?: string): WorkSettingsHandle {
    const store = workSettingsStore();
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);

    useEffect(() => {
        void store.start();
    }, [store]);

    return useMemo(() => {
        const settings = settingsFor({ store: state.doc, mine: state.mine }, project);
        const write: SettingsWriter = (patch, scope = "global") => void store.update(patch, { scope, project });
        return Object.assign([settings, write] as [WebSettings, SettingsWriter], {
            settings,
            updateSettings: (patch: SettingsPatch) => write(patch, "global"),
            source: state.source,
        });
    }, [state, project, store]);
}

/**
 * The project whose settings the page shows, for a part that is drawn on every page and gets no project, such as a
 * label: the open project, or the scope of the all-projects page. Undefined on a page with neither.
 */
export const SettingsProjectContext = createContext<string | undefined>(undefined);

/** Starts the settings store and keeps the page's look and density on the open project's settings. */
export function WorkSettingsProvider({ children, project }: { children: ReactNode; project?: string }) {
    const { settings } = useWorkSettings(project);

    useEffect(() => {
        if (typeof document !== "undefined") {
            document.documentElement.dataset.look = settings.look;
            document.documentElement.dataset.density = settings.density;
        }
    }, [settings.look, settings.density]);

    return createElement(SettingsProjectContext.Provider, { value: project }, children);
}
