import { ConfirmPopover } from "@app/work/ui/arc-pro/confirm-popover/confirm-popover";
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { BoardDisplay } from "@app/work/ui/features/board/BoardBar";
import { useWidgetNotices } from "@app/work/ui/features/comments/widget-notices";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { BUILTIN_VIEWS } from "@app/work/ui/features/filters/filters";
import { SavedViewsManager } from "@app/work/ui/features/filters/SavedViewsManager";
import { COLUMN_LABEL } from "@app/work/ui/features/grid/columns";
import { COLUMN_ORDER_HELP, ColumnList, GROUP_LABEL } from "@app/work/ui/features/grid/GridToolbar";
import { ALL_PROJECTS_SCOPE } from "@app/work/ui/features/grid/GridView";
import { columnStates, shownColumns, sortingOf, sortParam, sortWords } from "@app/work/ui/features/grid/rows";
import { moveProject, orderProjects } from "@app/work/ui/features/overview/sidebar-projects";
import { TemplatesSettings } from "@app/work/ui/features/power";
import { BlocksSettings, WorkloadSettings } from "@app/work/ui/features/settings/BlocksSettings";
import { CalendarSettings } from "@app/work/ui/features/settings/CalendarSettings";
import { ConnectionSettings } from "@app/work/ui/features/settings/ConnectionSettings";
import { DetailSettings } from "@app/work/ui/features/settings/DetailSettings";
import { LabelsSettings } from "@app/work/ui/features/settings/LabelsSettings";
import { LinksSettings } from "@app/work/ui/features/settings/LinksSettings";
import { NotesSettings } from "@app/work/ui/features/settings/NotesSettings";
import {
    globalNotices,
    LEVEL_WORDS,
    levelOf,
    NOTICE_LEVELS,
    type NoticeConfig,
    noticeSummary,
    overrideWords,
} from "@app/work/ui/features/settings/notice";
import { PeopleSettings } from "@app/work/ui/features/settings/PeopleSettings";
import {
    Choice,
    CONTROL_CLASS,
    Group,
    isOneOf,
    NumberField,
    Setting,
    SettingsSearchField,
    SettingsSearchProvider,
    searchWords,
    useShownRows,
} from "@app/work/ui/features/settings/parts";
import {
    revertSettings,
    SETTINGS_DOCUMENTS,
    type SettingsChangeMade,
} from "@app/work/ui/features/settings/settings-documents";
import {
    buildSettingsFile,
    importNote,
    joinWords,
    type ReadSettingsFile,
    readSettingsFile,
} from "@app/work/ui/features/settings/settings-file";
import { TimeSettings } from "@app/work/ui/features/settings/TimeSettings";
import { GLOSSARY } from "@app/work/ui/lib/glossary";
import { useWorkWrite, workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { WORK_GROUPS, WORK_VIEWS, type WorkView } from "@app/work/ui/lib/search";
import {
    ASSIGN_KEY_CHOICES,
    BOARD_CARD_FIELDS,
    CREATE_SURFACES,
    DETAIL_PLACEMENTS,
    FILTER_LINES,
    followGlobalPatch,
    ROW_FACTS,
    type SettingsScope,
    STATE_FOLLOW_UPS,
    STATUS_BARS,
    useWorkSettings,
    type WebSettings,
    type WebSettingsDoc,
    WORK_DENSITIES,
    WORK_LOOKS,
    WORK_SETTINGS_DEFAULTS,
    type WorkUiSettings,
    workSettingsStore,
    writeLayerOf,
} from "@app/work/ui/lib/settings";
import { pushUndo } from "@app/work/ui/lib/undo";
import { stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { ChipGroup } from "@genesiscz/utils/ui/arc/chip-group/chip-group";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import type { DashboardThemeName } from "@genesiscz/utils/ui/dashboards";
import { DASHBOARD_THEMES, useDashboardTheme } from "@genesiscz/utils/ui/theme/dashboard-theme";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { ITEM_STATES, type ItemType } from "@genesiscz/utils/work/model/vocab";
import type { NotifyAction, NotifyLevel } from "@genesiscz/utils/work/rules/config";
import {
    type MachineSettingPath,
    type MachineSettingValue,
    REMINDER_LIMITS,
    TRIGGER_BATTERY_MODES,
    TRIGGER_MINUTES,
    type TriggerBatteryMode,
} from "@genesiscz/utils/work/triggers/types";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClientOnly } from "@tanstack/react-router";
import { Download, RotateCcw, Upload } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";

const THEME_LABEL: Record<DashboardThemeName, string> = {
    native: "Native",
    cyberpunk: "Cyberpunk",
    "gold-bento": "Gold bento",
};

// The words say what the choice does (W3-44): the kit's own palette, not a name a person has to know.
const LOOK_LABEL: Record<WorkUiSettings["look"], string> = { native: "Follow the theme", vitrinka: "Kit palette" };
const DENSITY_LABEL: Record<WorkUiSettings["density"], string> = { compact: "Compact", comfortable: "Comfortable" };
const VIEW_LABEL: Record<WorkView, string> = { tree: "Tree", list: "List", board: "Board", timeline: "Timeline" };
const PLACEMENT_LABEL: Record<WorkUiSettings["detailPlacement"], string> = {
    drawer: "Side panel",
    page: "Own page",
    modal: "Dialog",
};

const ASSIGN_KEY_LABEL: Record<WebSettings["assignKey"], string> = { menu: "Open the worker menu", claim: "Claim" };
const STATE_FOLLOW_UP_LABEL: Record<WebSettings["stateFollowUp"], string> = { menu: "In the menu", dialog: "A dialog" };
const ROW_FACTS_LABEL: Record<WebSettings["rowFacts"], string> = { plain: "The item", agents: "With agent facts" };
const CREATE_SURFACE_LABEL: Record<WebSettings["createWith"], string> = {
    panel: "Create panel",
    row: "Row in the list",
};
const STATUS_BAR_LABEL: Record<WebSettings["statusBar"], string> = { off: "Off", on: "On", hints: "With next keys" };
const FILTER_LINE_LABEL: Record<WebSettings["filterLine"], string> = { inline: "In the toolbar", line: "Own line" };

const CARD_FIELD_LABEL: Record<(typeof BOARD_CARD_FIELDS)[number], string> = {
    type: "Type",
    ref: "Ref",
    severity: "Severity",
    worker: "Worker",
    tags: "Tags",
    due: "Due",
    parent: "Parent",
    progress: "Progress",
};

/** The state columns a limit of items makes sense on, as on the board: work that waits or is under way. */
const WIP_STATES = ["spotted", "open", "active", "fixed", "reopened"] as const;

/** Whose columns the Columns setting shows: the shared set, or the own set of the tree or the list (M2-32). */
const COLUMN_VIEWS = ["shared", "tree", "list"] as const;
type ColumnView = (typeof COLUMN_VIEWS)[number];
const COLUMN_VIEW_LABEL: Record<ColumnView, string> = { shared: "Both views", tree: "Tree", list: "List" };

/** The states that go stale, in the order a person reads them (M3-14). */
const STALE_STATES = ["active", "fixed", "reopened"] as const;
const STALE_STATE_LABEL: Record<(typeof STALE_STATES)[number], string> = {
    active: "Active",
    fixed: "Fixed",
    reopened: "Reopened",
};

/** The view sets without one view's: that view uses the shared columns again. */
function withoutView(sets: WebSettings["viewColumns"], view: "tree" | "list"): WebSettings["viewColumns"] {
    const kept = view === "tree" ? sets.list : sets.tree;

    if (kept === undefined) {
        return {};
    }

    return view === "tree" ? { list: kept } : { tree: kept };
}

/** The grid always shows the title, so it is not one of the choices. */
const TREE_LEVELS = ["0", "1", "2", "all"] as const;
const TREE_LEVEL_LABEL: Record<(typeof TREE_LEVELS)[number], string> = {
    "0": "Tops only",
    "1": "1 level",
    "2": "2 levels",
    all: "All",
};
/** "All" keeps the deepest level a read returns open. */
const ALL_LEVELS = 8;

/** The sort keys the Settings page offers as a page's default. */
const SORT_CHOICES = [
    "severity",
    "due",
    "updated",
    "created",
    "start",
    "estimate",
    "state",
    "title",
    "project",
] as const;

/**
 * The picked values in the order the setting keeps: the ones that stay keep their place, a new one goes to the end.
 */
function keepOrder<T extends string>(current: readonly T[], picked: readonly string[], list: readonly T[]): T[] {
    const kept = current.filter((value) => picked.includes(value));
    const added = picked.filter((value): value is T => isOneOf(list, value) && !kept.includes(value));
    return [...kept, ...added];
}

/** The whole settings document as the store holds it, for export and for an undo of a reset. */
function useSettingsDoc(): {
    doc: WebSettingsDoc;
    source: "local" | "server";
    layer: ReturnType<typeof writeLayerOf>;
} {
    const store = workSettingsStore();
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);
    return { doc: state.doc, source: state.source, layer: writeLayerOf(state) };
}

/**
 * Every setting of the dashboard, each with what it changes. They live in the work store on this machine. The search
 * (`?q=`) keeps the rows whose name or detail holds its words.
 */
export function SettingsPage({ query, onQueryChange }: { query: string; onQueryChange: (query: string) => void }) {
    const { source, layer } = useSettingsDoc();
    const words = useMemo(() => searchWords(query), [query]);
    const groupsRef = useRef<HTMLDivElement>(null);
    const shown = useShownRows(groupsRef, words.length > 0);
    const [confirming, setConfirming] = useState(false);
    const [fileNote, setFileNote] = useState<string[]>();
    const client = useQueryClient();
    const fileRef = useRef<HTMLInputElement>(null);

    const reset = async (): Promise<void> => {
        const before = layer;
        setConfirming(false);
        await workSettingsStore().update(
            { ...WORK_SETTINGS_DEFAULTS, savedViews: layer.global.savedViews },
            { scope: "global" }
        );
        const written = writeLayerOf(workSettingsStore().get());
        // A reset can be taken back (W2-47); the saved views stay either way, and so does a setting changed since.
        pushUndo({
            label: "Settings reset to the defaults; saved views kept",
            undo: async () => ({ kept: await revertSettings({ before, written }) }),
        });
    };

    const exportDoc = async (): Promise<void> => {
        const documents: Record<string, unknown> = {};
        const unread: string[] = [];

        for (const one of SETTINGS_DOCUMENTS) {
            try {
                documents[one.key] = await one.read(client);
            } catch (error) {
                console.debug(`[work] ${one.key} not read for the export`, error);
                unread.push(one.words);
            }
        }

        const name = "work-web-settings.json";
        const text = SafeJSON.stringify(buildSettingsFile(documents, new Date().toISOString()), null, 2);
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        link.click();
        URL.revokeObjectURL(url);
        const kept = SETTINGS_DOCUMENTS.filter((one) => one.key in documents).map((one) =>
            one.describe(documents[one.key])
        );
        setFileNote([
            `Saved ${name}: ${joinWords(kept)}.`,
            ...(unread.length > 0 ? [`Left out, the work store did not answer: ${joinWords(unread)}.`] : []),
            "Triggers and reminders are not in it: they belong to this machine.",
        ]);
    };

    const importDoc = async (file: File): Promise<void> => {
        let read: ReadSettingsFile;

        try {
            read = readSettingsFile(
                SafeJSON.parse(await file.text()),
                SETTINGS_DOCUMENTS.map((one) => one.key)
            );
        } catch (error) {
            console.debug("[work] the settings file could not be read", error);
            setFileNote([`${file.name} is not a settings file this dashboard wrote; nothing changed.`]);
            return;
        }

        const made = new Map<string, SettingsChangeMade>();
        const brought: string[] = [];
        const failed: string[] = [];

        for (const one of SETTINGS_DOCUMENTS) {
            if (!(one.key in read.documents)) {
                continue;
            }

            try {
                const held = one.held ?? one.read;
                const before = await held(client);

                try {
                    await one.write(read.documents[one.key], client);
                } finally {
                    // Also after a write the server took only in part: the undo takes back what did change.
                    made.set(one.key, { before, written: await held(client) });
                }

                brought.push(one.describe(read.documents[one.key]));
            } catch (error) {
                console.debug(`[work] ${one.key} not written from the file`, error);
                failed.push(one.words);
            }
        }

        if (made.size > 0) {
            pushUndo({
                label: `Settings read from ${file.name}`,
                undo: async () => {
                    const kept: string[] = [];

                    for (const one of SETTINGS_DOCUMENTS) {
                        const change = made.get(one.key);

                        if (change !== undefined) {
                            const names = await one.revert(change, client);
                            kept.push(...names.map((name) => `${one.words}: ${name}`));
                        }
                    }

                    return { kept };
                },
            });
        }

        setFileNote(
            importNote({
                file: file.name,
                version: read.version,
                brought,
                missing: SETTINGS_DOCUMENTS.filter((one) => !(one.key in read.documents)).map((one) => one.words),
                unknown: read.unknown,
                failed,
            })
        );
    };

    return (
        <div className="flex flex-col pb-12" data-settings>
            <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Settings</h1>
                <p className="text-[0.8125rem] text-muted-foreground" data-settings-source={source}>
                    {source === "server"
                        ? "Kept in the work store on this machine, so every browser and a cleared profile get them too."
                        : "Kept in this browser until the work store answers; the first change copies them there."}{" "}
                    A change shows at once.
                </p>
                <span className="ml-auto flex flex-wrap items-center gap-1">
                    <Button
                        variant="quiet"
                        size="sm"
                        onClick={() => void exportDoc()}
                        title="Save the settings, the label looks, the saved views, the templates and the widget inbox switches to a JSON file"
                    >
                        <Download className="size-3.5" aria-hidden="true" />
                        Export
                    </Button>
                    <Button
                        variant="quiet"
                        size="sm"
                        onClick={() => fileRef.current?.click()}
                        title="Read the settings and the rest of an exported file; Undo puts back what was there"
                    >
                        <Upload className="size-3.5" aria-hidden="true" />
                        Import
                    </Button>
                    {/* Reset stands apart from the file buttons, so the three do not read as one sentence. */}
                    <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-border" />
                    <input
                        ref={fileRef}
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        aria-label="Settings file to import"
                        onChange={(event) => {
                            const file = event.currentTarget.files?.[0];
                            event.currentTarget.value = "";

                            if (file !== undefined) {
                                void importDoc(file);
                            }
                        }}
                    />
                    {confirming ? (
                        <span
                            className="flex items-center gap-1 text-[0.8125rem]"
                            role="group"
                            aria-label="Reset to defaults"
                        >
                            <span>Reset every setting? Saved views stay.</span>
                            <Button variant="quiet" size="sm" onClick={() => setConfirming(false)}>
                                Keep them
                            </Button>
                            <Button variant="danger" size="sm" onClick={() => void reset()}>
                                Reset
                            </Button>
                        </span>
                    ) : (
                        <Button variant="quiet" size="sm" onClick={() => setConfirming(true)}>
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            Reset to defaults
                        </Button>
                    )}
                </span>
                <SettingsSearchField query={query} shown={shown} onChange={onQueryChange} />
                {fileNote !== undefined && (
                    <div
                        className="w-full text-[0.75rem] text-muted-foreground"
                        role="status"
                        data-settings-file-note=""
                    >
                        {fileNote.map((line) => (
                            <p key={line} className="m-0">
                                {line}
                            </p>
                        ))}
                    </div>
                )}
            </header>
            {/* The settings live in the store and the browser, and the server renders the defaults. A control whose
                only difference is an attribute (the checked segment) is not patched by hydration, so the controls
                render in the browser only. */}
            <div ref={groupsRef} data-settings-searching={words.length > 0 ? "" : undefined}>
                <ClientOnly fallback={<LoadingRows />}>
                    <SettingsSearchProvider words={words}>
                        <SettingsGroups />
                    </SettingsSearchProvider>
                </ClientOnly>
            </div>
        </div>
    );
}

/** The glossary's words, so a search for one finds the glossary. */
const GLOSSARY_WORDS = Object.values(GLOSSARY)
    .map((entry) => entry.word)
    .join(" ");

/** The scope the grid settings are written to: every project, one project, or the page across projects. */
const EVERYWHERE = "";

function SettingsGroups() {
    const { settings, updateSettings } = useWorkSettings();
    const theme = useDashboardTheme("work");
    const projects = useQuery(workQuery("projects", {}));
    const { layer } = useSettingsDoc();
    const [scope, setScope] = useState(EVERYWHERE);
    const scoped = useWorkSettings(scope === EVERYWHERE ? undefined : scope);
    const scopedSettings = scoped.settings;
    const own = scope === EVERYWHERE ? undefined : layer.projects[scope];
    const writeScoped = (patch: Partial<WebSettings>): void => {
        const where: SettingsScope = scope === EVERYWHERE ? "global" : "project";
        scoped[1](patch, where);
    };
    const [columnView, setColumnView] = useState<ColumnView>("shared");
    const states = columnStates(scopedSettings.columns, scopedSettings.gridColumns, WORK_SETTINGS_DEFAULTS.columns);
    const viewSet = columnView === "shared" ? undefined : scopedSettings.viewColumns[columnView];
    const viewStates =
        viewSet === undefined
            ? states
            : columnStates(
                  viewSet,
                  viewSet.filter((column) => column.visible).map((column) => column.id),
                  WORK_SETTINGS_DEFAULTS.columns
              );
    const sortKeys = sortingOf(scopedSettings.sort.join(","));
    const scopeOptions = [
        { value: EVERYWHERE, label: "Every project" },
        { value: ALL_PROJECTS_SCOPE, label: "The all-projects page" },
        ...(projects.data ?? []).map((name) => ({ value: name, label: name })),
    ];

    return (
        <>
            <Group title="Look">
                <Setting
                    name="theme"
                    label="Theme"
                    detail="The colours of the whole dashboard. The switch in the top bar changes the same setting."
                >
                    <Choice
                        label="Theme"
                        list={DASHBOARD_THEMES}
                        labels={THEME_LABEL}
                        value={theme.theme}
                        onChange={theme.setTheme}
                    />
                </Setting>
                <Setting
                    name="look"
                    label="Component palette"
                    detail="The rows, cards and bars follow the theme's colours, or use the component kit's own palette with its monospace lane heads."
                >
                    <Choice
                        label="Component palette"
                        list={WORK_LOOKS}
                        labels={LOOK_LABEL}
                        value={settings.look}
                        onChange={(look) => updateSettings({ look })}
                    />
                </Setting>
            </Group>

            <Group title="Labels">
                <LabelsSettings />
            </Group>

            <Group title="Workspace">
                <Setting
                    name="defaultView"
                    label="Default view"
                    detail="The view a project opens in when its address names none."
                >
                    <Choice
                        label="Default view"
                        list={WORK_VIEWS}
                        labels={VIEW_LABEL}
                        value={settings.defaultView}
                        onChange={(defaultView) => updateSettings({ defaultView })}
                    />
                </Setting>
                <Setting
                    name="letterKeys"
                    label="One-letter shortcuts"
                    detail="Shortcuts of one letter or sign, such as C for a new item. Off leaves those with Cmd or Ctrl."
                >
                    <Switch
                        aria-label="One-letter shortcuts"
                        checked={settings.letterKeys}
                        onCheckedChange={(letterKeys) => updateSettings({ letterKeys })}
                    />
                </Setting>
                <Setting
                    name="assignKey"
                    label="The A key"
                    detail="Open the worker menu with Me first, or claim the item at once."
                    keywords="assign claim worker shortcut"
                >
                    <Choice
                        label="The A key"
                        list={ASSIGN_KEY_CHOICES}
                        labels={ASSIGN_KEY_LABEL}
                        value={settings.assignKey}
                        onChange={(assignKey) => updateSettings({ assignKey })}
                    />
                </Setting>
                <Setting
                    name="stateFollowUp"
                    label="Proof and reason of a state change"
                    detail="Asked inside the state menu, under the picked state, or in a dialog."
                >
                    <Choice
                        label="Proof and reason of a state change"
                        list={STATE_FOLLOW_UPS}
                        labels={STATE_FOLLOW_UP_LABEL}
                        value={settings.stateFollowUp}
                        onChange={(stateFollowUp) => updateSettings({ stateFollowUp })}
                    />
                </Setting>
                <Setting
                    name="createWith"
                    label="C creates in"
                    detail="A create panel, or the add row inside the list."
                    keywords="new item"
                >
                    <Choice
                        label="C creates in"
                        list={CREATE_SURFACES}
                        labels={CREATE_SURFACE_LABEL}
                        value={settings.createWith}
                        onChange={(createWith) => updateSettings({ createWith })}
                    />
                </Setting>
                <Setting
                    name="rowFacts"
                    label="List rows show"
                    detail="The item alone, or also the agent session, the newest commit or PR and who spotted it."
                >
                    <Choice
                        label="List rows show"
                        list={ROW_FACTS}
                        labels={ROW_FACTS_LABEL}
                        value={settings.rowFacts}
                        onChange={(rowFacts) => updateSettings({ rowFacts })}
                    />
                </Setting>
                <Setting
                    name="statusBar"
                    label="Status bar"
                    detail="The bar at the bottom with the last action and the sync state, with or without the next keys."
                >
                    <Choice
                        label="Status bar"
                        list={STATUS_BARS}
                        labels={STATUS_BAR_LABEL}
                        value={settings.statusBar}
                        onChange={(statusBar) => updateSettings({ statusBar })}
                    />
                </Setting>
                <Setting
                    name="treeOpenLevels"
                    label="Tree opens"
                    detail="How many levels of the tree are open when a project loads."
                >
                    <Choice
                        label="Tree opens"
                        list={TREE_LEVELS}
                        labels={TREE_LEVEL_LABEL}
                        value={
                            settings.treeOpenLevels >= 3
                                ? "all"
                                : (TREE_LEVELS.find((level) => level === String(settings.treeOpenLevels)) ?? "2")
                        }
                        onChange={(level) =>
                            updateSettings({ treeOpenLevels: level === "all" ? ALL_LEVELS : Number(level) })
                        }
                    />
                </Setting>
                <Setting
                    name="showClosed"
                    label="Show closed items"
                    detail="Done and dropped items show when the address does not say. The filter chip hides them again."
                >
                    <Switch
                        aria-label="Show closed items"
                        checked={settings.showClosed}
                        onCheckedChange={(showClosed) => updateSettings({ showClosed })}
                    />
                </Setting>
            </Group>

            <Group title="Links to files">
                <LinksSettings />
            </Group>

            <Group title="Item detail">
                <Setting
                    name="detailPlacement"
                    label="Item detail opens in"
                    detail="Beside the view, on a page of its own, or in a dialog over the view."
                >
                    <Choice
                        label="Item detail opens in"
                        list={DETAIL_PLACEMENTS}
                        labels={PLACEMENT_LABEL}
                        value={settings.detailPlacement}
                        onChange={(detailPlacement) => updateSettings({ detailPlacement })}
                    />
                </Setting>
                <DetailSettings />
                <Setting
                    name="peek"
                    label="Peek on hover"
                    detail="A pointer resting on an item's title opens its peek card. Space on a row opens it either way."
                >
                    <Switch
                        aria-label="Peek on hover"
                        checked={settings.peek.hover}
                        onCheckedChange={(hover) => updateSettings({ peek: { ...settings.peek, hover } })}
                    />
                </Setting>
                <Setting
                    name="peek.delayMs"
                    label="Peek delay"
                    detail="How long the pointer rests on a title before its peek card opens."
                    off={settings.peek.hover ? undefined : "turn on Peek on hover first"}
                >
                    <NumberField
                        label="Peek delay"
                        value={settings.peek.delayMs}
                        min={100}
                        max={3000}
                        step={100}
                        unit="ms"
                        disabled={!settings.peek.hover}
                        onCommit={(delayMs) => updateSettings({ peek: { ...settings.peek, delayMs } })}
                    />
                </Setting>
            </Group>

            <Group title="Tracker connection" keywords="connector tracker mcp http api token pairings outside">
                <ConnectionSettings />
            </Group>

            <Group title="Grid">
                <Setting
                    name="projects"
                    label="Settings for"
                    detail="The grid settings below hold for every project, or only for one project or the all-projects page, over the ones for every project."
                >
                    <select
                        aria-label="Settings for"
                        className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                        value={scope}
                        onChange={(event) => setScope(event.currentTarget.value)}
                    >
                        {scopeOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                </Setting>
                {own !== undefined && Object.keys(own).length > 0 && (
                    <p className="flex items-center gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2 text-[0.75rem] text-muted-foreground">
                        This scope has its own {Object.keys(own).join(", ")}.
                        <button
                            type="button"
                            className="work-link"
                            onClick={() => {
                                writeScoped(followGlobalPatch(own));
                            }}
                        >
                            Follow the settings for every project again
                        </button>
                    </p>
                )}
                <Setting
                    name="columns"
                    label="Columns"
                    detail={`${COLUMN_ORDER_HELP} The tree and the list can each keep their own columns; a change in a grid changes that view's own set.`}
                    wide
                >
                    <Choice
                        label="Columns of"
                        list={COLUMN_VIEWS}
                        labels={COLUMN_VIEW_LABEL}
                        value={columnView}
                        onChange={setColumnView}
                    />
                    {columnView !== "shared" && (
                        <p className="text-[0.75rem] text-muted-foreground" data-e2e="work-view-columns-note">
                            {viewSet === undefined ? (
                                `The ${COLUMN_VIEW_LABEL[columnView].toLowerCase()} uses the shared columns until you change one here or in its grid.`
                            ) : (
                                <>
                                    The {COLUMN_VIEW_LABEL[columnView].toLowerCase()} keeps its own columns.{" "}
                                    <button
                                        type="button"
                                        className="work-link"
                                        onClick={() =>
                                            writeScoped({
                                                viewColumns: withoutView(scopedSettings.viewColumns, columnView),
                                            })
                                        }
                                    >
                                        Use the shared columns again
                                    </button>
                                </>
                            )}
                        </p>
                    )}
                    <div className="max-w-md rounded-md border border-[var(--work-hairline)] p-1">
                        <ColumnList
                            states={viewStates}
                            onChange={(next) =>
                                columnView === "shared"
                                    ? writeScoped({ columns: next, gridColumns: shownColumns(next) })
                                    : writeScoped({
                                          viewColumns: { ...scopedSettings.viewColumns, [columnView]: next },
                                      })
                            }
                        />
                    </div>
                </Setting>
                <Setting name="sort" label="Default sort" detail={WORK_SETTING_DETAILS_SORT} wide>
                    <div className="flex flex-wrap items-center gap-1">
                        {sortKeys.map((key, at) => (
                            <span
                                key={key.id}
                                className="work-count inline-flex items-center gap-1 rounded-sm border border-[var(--work-hairline)] px-1.5 py-0.5"
                            >
                                {at + 1}. {COLUMN_LABEL[key.id]}, {sortWords(key.id, key.desc)}
                                <button
                                    type="button"
                                    className="work-link px-1"
                                    aria-label={`Turn ${COLUMN_LABEL[key.id]} the other way`}
                                    onClick={() =>
                                        writeScoped({
                                            sort: (
                                                sortParam(
                                                    sortKeys.map((one) =>
                                                        one.id === key.id ? { ...one, desc: !one.desc } : one
                                                    )
                                                ) ?? ""
                                            )
                                                .split(",")
                                                .filter(Boolean),
                                        })
                                    }
                                >
                                    Turn
                                </button>
                                <button
                                    type="button"
                                    className="work-link px-1"
                                    aria-label={`Remove ${COLUMN_LABEL[key.id]} from the sort`}
                                    onClick={() =>
                                        writeScoped({
                                            sort: scopedSettings.sort.filter(
                                                (word) => word.replace(/^-/, "") !== key.id
                                            ),
                                        })
                                    }
                                >
                                    Remove
                                </button>
                            </span>
                        ))}
                        <select
                            aria-label="Add a sort key"
                            className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                            value=""
                            onChange={(event) => {
                                const id = event.currentTarget.value;

                                if (id !== "") {
                                    writeScoped({ sort: [...scopedSettings.sort, id] });
                                }
                            }}
                        >
                            <option value="">{sortKeys.length === 0 ? "Manual order. Sort by…" : "Then by…"}</option>
                            {SORT_CHOICES.filter((id) => !sortKeys.some((key) => key.id === id)).map((id) => (
                                <option key={id} value={id}>
                                    {COLUMN_LABEL[id]}
                                </option>
                            ))}
                        </select>
                    </div>
                </Setting>
                <Setting
                    name="groupBy"
                    label="Group the list by"
                    detail="Up to two levels of group heads in the list; the bar over the list changes the same setting."
                    wide
                >
                    <div className="flex flex-wrap items-center gap-2">
                        {[0, 1].map((level) => (
                            <select
                                key={level}
                                aria-label={level === 0 ? "Group by" : "Then by"}
                                className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                                disabled={level === 1 && scopedSettings.groupBy[0] === undefined}
                                value={scopedSettings.groupBy[level] ?? ""}
                                onChange={(event) => {
                                    const value = event.currentTarget.value;
                                    const next = [...scopedSettings.groupBy];

                                    if (value === "") {
                                        next.splice(level);
                                    } else {
                                        next[level] = value;
                                    }

                                    writeScoped({
                                        groupBy: next.filter((name, at) => next.indexOf(name) === at).slice(0, 2),
                                    });
                                }}
                            >
                                <option value="">{level === 0 ? "No groups" : "No second level"}</option>
                                {WORK_GROUPS.map((name) => (
                                    <option key={name} value={name}>
                                        {GROUP_LABEL[name]}
                                    </option>
                                ))}
                            </select>
                        ))}
                    </div>
                </Setting>
                <Setting
                    name="density"
                    label="Density"
                    detail="Row height: 32 px when compact, 40 px when comfortable."
                >
                    <Choice
                        label="Density"
                        list={WORK_DENSITIES}
                        labels={DENSITY_LABEL}
                        value={scopedSettings.density}
                        onChange={(density) => writeScoped({ density })}
                    />
                </Setting>
                <Setting
                    name="hideContainers"
                    label="Work items only in the list"
                    detail="Hide epics, features and handoffs in the list, so it holds what someone can pick up."
                >
                    <Switch
                        aria-label="Work items only in the list"
                        checked={scopedSettings.hideContainers}
                        onCheckedChange={(hideContainers) => writeScoped({ hideContainers })}
                    />
                </Setting>
                <Setting
                    name="listPath"
                    id="setting-listPath"
                    label="Where each row hangs"
                    detail="The list shows the titles of a row's parents after its title, so rows with the same title differ. The list's Display menu has the same switch."
                    keywords="parent path same title display"
                >
                    <Switch
                        aria-label="Where each row hangs"
                        checked={scopedSettings.listPath}
                        onCheckedChange={(listPath) => writeScoped({ listPath })}
                    />
                </Setting>
                <Setting
                    name="staleDays"
                    label="Stale after"
                    detail="The In state column marks an item that stays longer than this in one state. Quiet for too long, under Times, counts the days since its last change instead."
                    wide
                >
                    <div className="flex flex-wrap items-center gap-4">
                        {STALE_STATES.map((state) => (
                            <span key={state} className="flex items-center gap-1.5 text-sm">
                                {STALE_STATE_LABEL[state]}
                                <NumberField
                                    label={`Days ${STALE_STATE_LABEL[state].toLowerCase()} before an item is stale`}
                                    value={scopedSettings.staleDays[state]}
                                    min={1}
                                    max={365}
                                    unit="days"
                                    onCommit={(days) =>
                                        writeScoped({ staleDays: { ...scopedSettings.staleDays, [state]: days } })
                                    }
                                />
                            </span>
                        ))}
                    </div>
                </Setting>
            </Group>

            <Group title="Times">
                <TimeSettings settings={scopedSettings} write={writeScoped} />
            </Group>

            <Group title="Filters">
                <Setting
                    name="filterLine"
                    label="Filter chips"
                    detail="In the toolbar, or on their own line while a filter is on."
                >
                    <Choice
                        label="Filter chips"
                        list={FILTER_LINES}
                        labels={FILTER_LINE_LABEL}
                        value={settings.filterLine}
                        onChange={(filterLine) => updateSettings({ filterLine })}
                    />
                </Setting>
                <Setting
                    name="quickViews"
                    label="Quick views"
                    detail="The built-in views listed first in the Views menu of the toolbar, in this order."
                    wide
                >
                    <ChipGroup
                        label="Quick views"
                        options={BUILTIN_VIEWS.map((view) => ({ value: view.id, label: view.name }))}
                        value={scopedSettings.quickViews}
                        onValueChange={(picked) =>
                            writeScoped({
                                quickViews: keepOrder(
                                    scopedSettings.quickViews,
                                    picked,
                                    BUILTIN_VIEWS.map((view) => view.id)
                                ),
                            })
                        }
                    />
                </Setting>
            </Group>

            <Group title="Board">
                <Setting
                    name="board"
                    label="Board choices"
                    detail="Epics and features in the state lanes, empty columns, and the most items a column should hold. The bar above the board changes the same setting."
                    wide
                >
                    <BoardDisplay
                        choices={scopedSettings.board}
                        onChange={(board) => writeScoped({ board })}
                        hiddenContainers={0}
                        columns={WIP_STATES.map((id) => ({ id, title: stateFace(id).label }))}
                    />
                </Setting>
                <Setting
                    name="boardFolded"
                    label="Folded board columns"
                    detail="These columns are narrow rails with a name and a count; a click opens one."
                    wide
                >
                    <ChipGroup
                        label="Folded board columns"
                        options={ITEM_STATES.map((id) => ({ value: id, label: stateFace(id).label }))}
                        value={settings.boardFolded}
                        onValueChange={(boardFolded) => updateSettings({ boardFolded })}
                    />
                </Setting>
                <Setting
                    name="boardCardFields"
                    label="Board card fields"
                    detail="What a card on the board shows under its title."
                    wide
                >
                    <ChipGroup
                        label="Board card fields"
                        options={BOARD_CARD_FIELDS.map((value) => ({ value, label: CARD_FIELD_LABEL[value] }))}
                        value={settings.boardCardFields}
                        onValueChange={(picked) =>
                            updateSettings({
                                boardCardFields: keepOrder(settings.boardCardFields, picked, BOARD_CARD_FIELDS),
                            })
                        }
                    />
                </Setting>
            </Group>

            <Group title="Calendar">
                <CalendarSettings />
            </Group>

            <Group title="Changes">
                <Setting
                    name="toastOnRemoteChange"
                    label="Note changes made elsewhere"
                    detail="A quiet note when the CLI or another session changes an item on screen."
                >
                    <Switch
                        aria-label="Note changes made elsewhere"
                        checked={settings.toastOnRemoteChange}
                        onCheckedChange={(toastOnRemoteChange) => updateSettings({ toastOnRemoteChange })}
                    />
                </Setting>
                <Setting
                    name="confirmDrop"
                    label="Confirm before a drop"
                    detail="Ask before an item is dropped from the board or a list."
                >
                    <Switch
                        aria-label="Confirm before a drop"
                        checked={settings.confirmDrop}
                        onCheckedChange={(confirmDrop) => updateSettings({ confirmDrop })}
                    />
                </Setting>
            </Group>

            <NotesSettings />
            <Group title="People and workers">
                <PeopleSettings />
            </Group>

            <Group title="Notices">
                <Setting
                    name="notify"
                    label="Changes to watched items"
                    detail="Count a change made elsewhere to an item you watch, or below a watched epic, in the bell, with one quiet note."
                >
                    <Switch
                        aria-label="Notices for watched items"
                        checked={settings.notify.watched}
                        onCheckedChange={(watched) => updateSettings({ notify: { ...settings.notify, watched } })}
                    />
                </Setting>
                <Setting
                    name="notify"
                    label="Mentions of you"
                    detail="Count a comment that names @owner or @me in the bell, with one quiet note."
                >
                    <Switch
                        aria-label="Notices for mentions of you"
                        checked={settings.notify.mentions}
                        onCheckedChange={(mentions) => updateSettings({ notify: { ...settings.notify, mentions } })}
                    />
                </Setting>
                <WidgetNoticeSettings />
            </Group>

            <Group title="Triggers">
                <TriggerSettings />
            </Group>

            <Group title="Reminders">
                <ReminderSettings />
            </Group>

            <Group title="Sidebar, tab and marks">
                <Setting
                    name="sidebar"
                    label="Projects in the sidebar"
                    detail="Their order, and the ones you hide (the open project always shows). Up and down set the order."
                    wide
                >
                    <ul className="flex flex-col gap-1" data-sidebar-projects>
                        {moveList(projects.data ?? [], settings.sidebar.order).map((name, at, list) => {
                            const hidden = settings.sidebar.hidden.includes(name);
                            return (
                                <li
                                    key={name}
                                    className="flex items-center gap-2 text-[0.8125rem]"
                                    data-sidebar-project={name}
                                >
                                    <span className={hidden ? "flex-1 text-muted-foreground line-through" : "flex-1"}>
                                        {name}
                                    </span>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={at === 0}
                                        aria-label={`Move ${name} up`}
                                        onClick={() =>
                                            updateSettings({
                                                sidebar: {
                                                    ...settings.sidebar,
                                                    order: moveProject(
                                                        projects.data ?? [],
                                                        settings.sidebar.order,
                                                        name,
                                                        -1
                                                    ),
                                                },
                                            })
                                        }
                                    >
                                        Up
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={at === list.length - 1}
                                        aria-label={`Move ${name} down`}
                                        onClick={() =>
                                            updateSettings({
                                                sidebar: {
                                                    ...settings.sidebar,
                                                    order: moveProject(
                                                        projects.data ?? [],
                                                        settings.sidebar.order,
                                                        name,
                                                        1
                                                    ),
                                                },
                                            })
                                        }
                                    >
                                        Down
                                    </Button>
                                    <Switch
                                        aria-label={`Show ${name} in the sidebar`}
                                        checked={!hidden}
                                        onCheckedChange={(shown) =>
                                            updateSettings({
                                                sidebar: {
                                                    ...settings.sidebar,
                                                    hidden: shown
                                                        ? settings.sidebar.hidden.filter((one) => one !== name)
                                                        : [...settings.sidebar.hidden, name],
                                                },
                                            })
                                        }
                                    />
                                </li>
                            );
                        })}
                    </ul>
                </Setting>
                <Setting
                    name="sidebar"
                    label="Open counts in the sidebar"
                    detail="A small number after each project: its items that are not done or dropped."
                >
                    <Switch
                        aria-label="Open counts in the sidebar"
                        checked={settings.sidebar.counts}
                        onCheckedChange={(counts) => updateSettings({ sidebar: { ...settings.sidebar, counts } })}
                    />
                </Setting>
                <Setting
                    name="tab"
                    label="Count in the tab title"
                    detail="The browser tab starts with a number: what waits for your confirm, every open item, or nothing."
                >
                    <Choice
                        label="Count in the tab title"
                        list={TAB_COUNTS}
                        labels={TAB_COUNT_LABEL}
                        value={settings.tab.count}
                        onChange={(count) => updateSettings({ tab: { ...settings.tab, count } })}
                    />
                </Setting>
                <Setting
                    name="tab"
                    label="Filter changes and Back"
                    detail="A filter change replaces the address, so Back leaves the page; or each change is a step Back undoes."
                >
                    <Choice
                        label="Filter changes and Back"
                        list={FILTER_HISTORY}
                        labels={FILTER_HISTORY_LABEL}
                        value={settings.tab.filterHistory}
                        onChange={(filterHistory) => updateSettings({ tab: { ...settings.tab, filterHistory } })}
                    />
                </Setting>
                <Setting
                    name="changes"
                    label="Mark changed rows"
                    detail="A dot on grid rows that changed since your last look. Mark all as seen on the overview moves the look."
                >
                    <Switch
                        aria-label="Mark changed rows"
                        checked={settings.changes.mark}
                        onCheckedChange={(mark) => updateSettings({ changes: { ...settings.changes, mark } })}
                    />
                </Setting>
                <Setting
                    name="tagClick"
                    label="A click on a row's tag"
                    detail="Filter by the tag (Cmd-click hides it; the pencil beside the tags edits them), or open the tag editor."
                >
                    <Choice
                        label="A click on a row's tag"
                        list={TAG_CLICKS}
                        labels={TAG_CLICK_LABEL}
                        value={settings.tagClick}
                        onChange={(tagClick) => updateSettings({ tagClick })}
                    />
                </Setting>
            </Group>

            <Group
                title="Lists of the overview, a project and search"
                keywords="blocks sections at a glance band start page before you type"
            >
                <BlocksSettings />
            </Group>

            <Group title="Workload">
                <WorkloadSettings />
            </Group>

            <Group title="Glossary" keywords={GLOSSARY_WORDS}>
                {/* The app's own words, from the same source as the tooltips on them (W3-10). */}
                <dl
                    className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-[var(--work-pad-x)] py-2 text-[0.8125rem]"
                    data-glossary
                >
                    {Object.values(GLOSSARY).map((entry) => (
                        <Fragment key={entry.word}>
                            <dt className="font-medium">{entry.word}</dt>
                            <dd className="m-0 text-muted-foreground">{entry.means}</dd>
                        </Fragment>
                    ))}
                </dl>
            </Group>

            <Group title="Saved views" keywords="filters views menu">
                {/* The saved views live on the server (web.views); the Views menu shows the same list (W3-46). */}
                <SavedViewsManager />
            </Group>

            <Group title="Templates" keywords="create dialog new item template">
                {/* The create dialog's templates live on the server (work.templates), per type and project (M1-15). */}
                <TemplatesSettings />
            </Group>
        </>
    );
}

const TAB_COUNTS = ["waits", "open", "none"] as const;
const TAB_COUNT_LABEL: Record<(typeof TAB_COUNTS)[number], string> = {
    waits: "To confirm",
    open: "Open items",
    none: "None",
};
const FILTER_HISTORY = ["replace", "push"] as const;
const FILTER_HISTORY_LABEL: Record<(typeof FILTER_HISTORY)[number], string> = {
    replace: "Back leaves the page",
    push: "Back undoes a filter",
};
const TAG_CLICKS = ["filter", "edit"] as const;
const TAG_CLICK_LABEL: Record<(typeof TAG_CLICKS)[number], string> = { filter: "Filters", edit: "Edits the tags" };

/** Every project in the sidebar's order, hidden ones included, for the order list. */
function moveList(projects: readonly string[], order: readonly string[]): string[] {
    return orderProjects(projects, { order: [...order], hidden: [] });
}

const WORK_SETTING_DETAILS_SORT =
    "How the list sorts when its address names no sort; the first key first. A click on a column head sorts the list for the moment, Shift adds a key.";

/** The two switches of the GenesisTools widget inbox; the store's notifier reads them, so they hold for every surface. */
function WidgetNoticeSettings() {
    const [widget, setWidget] = useWidgetNotices();

    return (
        <>
            <Setting
                name="notify"
                label="Watched changes in the widget inbox"
                detail="Send one quiet widget inbox line when somebody else changes an item you watch, or one below a watched epic. Off by default: a busy epic changes often."
            >
                <Switch
                    aria-label="Widget inbox lines for watched items"
                    checked={widget.watched}
                    onCheckedChange={(watched) => setWidget({ watched })}
                />
            </Setting>
            <Setting
                name="notify"
                label="Mentions in the widget inbox"
                detail="Send one quiet widget inbox line when a comment names @owner or @me."
            >
                <Switch
                    aria-label="Widget inbox lines for mentions of you"
                    checked={widget.mentions}
                    onCheckedChange={(mentions) => setWidget({ mentions })}
                />
            </Setting>
        </>
    );
}

/** One command of a read-only setting, with a copy button: the change happens in a terminal, not here. */
function CommandLine({ command }: { command: string }) {
    return (
        <div className="flex min-w-0 items-center gap-1" data-command="">
            <code className="work-ref min-w-0 shrink [overflow-wrap:anywhere]">{command}</code>
            <CopyButton text={command} label="Copy the command" />
        </div>
    );
}

function hourWords(hour: number): string {
    return `${String(hour).padStart(2, "0")}:00`;
}

/**
 * One machine setting in a control (machineSet). The control keeps the value it was given until the triggers read
 * catches up, so a switch or a number never jumps back while the write is on its way; a refused write puts the stored
 * value back and says why. Every write can be undone.
 */
function useMachineSetting<T extends MachineSettingValue>(path: MachineSettingPath, stored: T) {
    const write = useWorkWrite("machineSet");
    const [wanted, setWanted] = useState<T>();

    useEffect(() => {
        if (wanted !== undefined && wanted === stored) {
            setWanted(undefined);
        }
    }, [wanted, stored]);

    const set = (next: T): void => {
        if (next === (wanted ?? stored)) {
            return;
        }

        setWanted(next);
        write.mutate({ params: { path, value: next } }, { onError: () => setWanted(undefined) });
    };

    return { shown: wanted ?? stored, set, error: write.error };
}

function MachineSwitch({ path, stored, label }: { path: MachineSettingPath; stored: boolean; label: string }) {
    const setting = useMachineSetting(path, stored);

    return (
        <span className="flex flex-col items-end gap-1">
            <Switch aria-label={label} checked={setting.shown} onCheckedChange={setting.set} data-machine={path} />
            <InlineError error={setting.error} typed={false} />
        </span>
    );
}

/** A whole number in its bounds; it is written on Enter or when the field loses focus, and Escape puts it back. */
function MachineNumber({
    path,
    stored,
    limits,
    unit,
    label,
    disabled = false,
}: {
    path: MachineSettingPath;
    stored: number;
    limits: { min: number; max: number };
    unit: string;
    label: string;
    disabled?: boolean;
}) {
    const setting = useMachineSetting(path, stored);

    return (
        <span className="flex flex-col items-end gap-1" data-machine={path}>
            <NumberField
                label={label}
                value={setting.shown}
                min={limits.min}
                max={limits.max}
                unit={unit}
                disabled={disabled}
                onCommit={setting.set}
            />
            <InlineError error={setting.error} typed={false} />
        </span>
    );
}

const HOURS = Array.from(
    { length: REMINDER_LIMITS.hour.max - REMINDER_LIMITS.hour.min + 1 },
    (_, at) => REMINDER_LIMITS.hour.min + at
);

function HourSelect({ stored, disabled }: { stored: number; disabled: boolean }) {
    const setting = useMachineSetting("reminders.due.hour", stored);

    return (
        <span className="flex flex-col items-end gap-1">
            <label className="flex items-center gap-1.5 text-sm">
                <span className="text-muted-foreground">from</span>
                <select
                    aria-label="The first hour of the due-day reminder"
                    className={CONTROL_CLASS}
                    value={setting.shown}
                    disabled={disabled}
                    title={disabled ? "Turn the due-day reminder on first" : undefined}
                    data-machine="reminders.due.hour"
                    onChange={(changed) => setting.set(Number(changed.currentTarget.value))}
                >
                    {HOURS.map((hour) => (
                        <option key={hour} value={hour}>
                            {hourWords(hour)}
                        </option>
                    ))}
                </select>
            </label>
            <InlineError error={setting.error} typed={false} />
        </span>
    );
}

const BATTERY_LABEL: Record<TriggerBatteryMode, string> = {
    normal: "As on power",
    slow: "Slower",
    skip: "Wait for power",
};

function BatteryChoice({ stored }: { stored: TriggerBatteryMode }) {
    const setting = useMachineSetting<TriggerBatteryMode>("triggers.onBattery", stored);

    return (
        <span className="flex flex-col items-start gap-1" data-machine="triggers.onBattery">
            <Choice
                label="On battery"
                list={TRIGGER_BATTERY_MODES}
                labels={BATTERY_LABEL}
                value={setting.shown}
                onChange={setting.set}
            />
            <InlineError error={setting.error} typed={false} />
        </span>
    );
}

/**
 * The notice level of one action, for every item type at once or per type ("By type"), written as a global notify
 * rule (configSet with scope global) with undo. A level that differs between types shows as Mixed with its parts, and
 * a project rule that wins over the global one is named.
 */
function NoticePicker({
    action,
    label,
    config,
}: {
    action: NotifyAction;
    label: string;
    config: NoticeConfig | undefined;
}) {
    const write = useWorkWrite("configSet");
    const [open, setOpen] = useState(false);
    // The level just chosen, shown until the config read it was chosen on is replaced by a new one.
    const [wanted, setWanted] = useState<{ key: ItemType | "*"; level: NotifyLevel; on: NoticeConfig | undefined }>();
    const panel = useId();
    const chosen = wanted !== undefined && wanted.on === config ? wanted : undefined;
    const notices = globalNotices(config, action).map((notice) =>
        chosen !== undefined && (chosen.key === "*" || chosen.key === notice.type)
            ? { ...notice, level: chosen.level }
            : notice
    );
    const summary = noticeSummary(notices);
    const overrides = config === undefined ? "" : overrideWords(config.project, notices);
    const set = (key: ItemType | "*", value: string): void => {
        const level = levelOf(value);

        if (level === undefined) {
            return;
        }

        setWanted({ key, level, on: config });
        write.mutate(
            { params: { scope: "global", notify: { type: key, action, level } } },
            { onError: () => setWanted(undefined) }
        );
    };

    if (notices.length === 0) {
        return <LoadingRows />;
    }

    return (
        <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1" data-notice={action}>
            <span className="pt-1.5 text-sm">{label}</span>
            <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                    <select
                        aria-label={`${label}: the notice level for every type`}
                        className={CONTROL_CLASS}
                        value={summary.level ?? "mixed"}
                        data-notice-select="*"
                        onChange={(changed) => set("*", changed.currentTarget.value)}
                    >
                        {summary.level === undefined && (
                            <option value="mixed" disabled>
                                Mixed
                            </option>
                        )}
                        {NOTICE_LEVELS.map((level) => (
                            <option key={level} value={level}>
                                {LEVEL_WORDS[level]}
                            </option>
                        ))}
                    </select>
                    <button
                        type="button"
                        aria-expanded={open}
                        aria-controls={panel}
                        className="h-8 rounded-md px-2 text-sm text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
                        onClick={() => setOpen((was) => !was)}
                    >
                        {open ? "Hide the types" : "By type"}
                    </button>
                </div>
                <p className="text-xs text-muted-foreground" data-notice-words="">
                    {summary.words}
                    {overrides === "" ? null : <span className="work-tone-warn"> {overrides}</span>}
                </p>
                {open && (
                    <div
                        id={panel}
                        className="grid max-w-3xl grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-x-4 gap-y-1.5"
                    >
                        {notices.map((notice) => (
                            <label key={notice.type} className="flex items-center justify-between gap-2 text-sm">
                                <span className="text-muted-foreground">{typeFace(notice.type).label}</span>
                                <select
                                    aria-label={`${label}: the notice level for ${typeFace(notice.type).label}`}
                                    className={CONTROL_CLASS}
                                    value={notice.level}
                                    data-notice-select={notice.type}
                                    onChange={(changed) => set(notice.type, changed.currentTarget.value)}
                                >
                                    {NOTICE_LEVELS.map((level) => (
                                        <option key={level} value={level}>
                                            {LEVEL_WORDS[level]}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        ))}
                    </div>
                )}
                <InlineError error={write.error} typed={false} />
            </div>
        </div>
    );
}

/**
 * The reminders of this Mac (machine.reminders): the due day and an old wait, each told once to the inbox by the
 * triggers run. Each value is a control that writes the machine file through machineSet; where their notice goes is a
 * global notify rule, which its level pickers write through configSet.
 */
function ReminderSettings() {
    const read = useQuery(workQuery("triggers", {}));
    const config = useQuery(workQuery("config", {}));

    if (read.isPending) {
        return <LoadingRows />;
    }

    // A read that fails again keeps the settings it read last, under a line that says so (Y-01).
    if (read.data === undefined) {
        return <ReadError what="This machine's settings" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    const { due, wait } = read.data.reminders;

    return (
        <>
            {read.isError && (
                <ReadError what="This machine's settings" read={read} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            <Setting
                name="reminders"
                label="Due day"
                detail={
                    due.enabled
                        ? `On the day an open item is due, and once more the day after while it stays open, the inbox gets one notice from ${hourWords(due.hour)}.`
                        : "Off. No notice on the day an item is due."
                }
            >
                <div className="flex items-start gap-4">
                    <HourSelect stored={due.hour} disabled={!due.enabled} />
                    <MachineSwitch path="reminders.due.enabled" stored={due.enabled} label="Due-day reminder" />
                </div>
            </Setting>
            <Setting
                name="reminders"
                label="Old wait"
                detail={
                    wait.enabled
                        ? `A wait open for ${wait.afterDays} days gets one notice; a snooze never does.`
                        : "Off. No notice for a wait, however old."
                }
            >
                <div className="flex items-start gap-4">
                    <MachineNumber
                        path="reminders.wait.afterDays"
                        stored={wait.afterDays}
                        limits={REMINDER_LIMITS.afterDays}
                        unit="days"
                        label="Days before a wait gets its nudge"
                        disabled={!wait.enabled}
                    />
                    <MachineSwitch path="reminders.wait.enabled" stored={wait.enabled} label="Old-wait nudge" />
                </div>
            </Setting>
            <Setting
                name="reminders"
                label="Where the reminders go"
                detail="Where each reminder's notice goes, for every item type or per type. It is a global rule; a project's own rule still wins in that project."
                wide
            >
                {config.isError && config.data === undefined ? (
                    <ReadError read={config} />
                ) : (
                    <div className="flex flex-col gap-3">
                        {config.isError && <ReadError read={config} className="px-0" />}
                        <NoticePicker action="due" label="Due day" config={config.data} />
                        <NoticePicker action="wait-nudge" label="Old wait" config={config.data} />
                    </div>
                )}
            </Setting>
        </>
    );
}

function batteryWords(settings: { onBattery: "normal" | "slow" | "skip"; batteryEveryMinutes: number }): string {
    switch (settings.onBattery) {
        case "normal":
            return "On battery the checks run as on power.";
        case "slow":
            return `On battery a forge check runs every ${settings.batteryEveryMinutes} minutes; a date is checked as on power.`;
        case "skip":
            return "On battery the forge checks wait for power; a date is checked as on power.";
    }
}

/**
 * The trigger checks of this Mac (spec WorkWaitsTriggers P6): whether the daemon task runs them, how often on power and
 * on battery, and the notice a firing sends. The cadence is a setting of the machine file, because each Mac checks for
 * itself; its controls write it through machineSet, and the notice level of a firing through configSet. The daemon task
 * has an Install and an Uninstall button (triggersInstall, triggersUninstall); the command stays as a second way.
 */
function TriggerSettings() {
    const read = useQuery(workQuery("triggers", {}));
    const config = useQuery(workQuery("config", {}));
    // After an install or an uninstall the row changes, and the keyboard goes to the button that takes its place.
    const [handOff, setHandOff] = useState(false);

    if (read.isPending) {
        return <LoadingRows />;
    }

    // A read that fails again keeps the settings it read last, under a line that says so (Y-01).
    if (read.data === undefined) {
        return <ReadError what="This machine's settings" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    const { scheduled, settings } = read.data;

    return (
        <>
            {read.isError && (
                <ReadError what="This machine's settings" read={read} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            <Setting
                name="triggers"
                label="Who runs the checks"
                detail={
                    scheduled === true
                        ? "The daemon task work-triggers checks the due triggers every 5 minutes."
                        : scheduled === false
                          ? "No daemon task runs them yet, so a trigger fires only on a manual run."
                          : "The daemon config cannot be read, so it is not known whether a task runs them."
                }
                wide={scheduled !== true}
            >
                {scheduled === true ? (
                    <TriggerUninstall focus={handOff} onDone={() => setHandOff(true)} />
                ) : scheduled === false ? (
                    <TriggerInstall focus={handOff} onDone={() => setHandOff(true)} />
                ) : (
                    <CommandLine command={toolCommand("work", "triggers-install")} />
                )}
            </Setting>
            <Setting
                name="triggers"
                label="How often on power"
                detail="A forge check runs at most this often; a date is checked on every run. Each Mac checks for itself, so its machine file keeps it."
            >
                <MachineNumber
                    path="triggers.everyMinutes"
                    stored={settings.everyMinutes}
                    limits={TRIGGER_MINUTES}
                    unit="minutes"
                    label="Minutes between forge checks on power"
                />
            </Setting>
            <Setting name="triggers" label="On battery" detail={batteryWords(settings)} wide>
                <div className="flex flex-wrap items-start gap-4">
                    <BatteryChoice stored={settings.onBattery} />
                    {settings.onBattery === "slow" && (
                        <MachineNumber
                            path="triggers.batteryEveryMinutes"
                            stored={settings.batteryEveryMinutes}
                            limits={TRIGGER_MINUTES}
                            unit="minutes"
                            label="Minutes between forge checks on battery"
                        />
                    )}
                </div>
            </Setting>
            <Setting
                name="triggers"
                label="When a trigger fires"
                detail="It clears the item's wait, or only notes it, and sends a notice at this level. It is a global rule; a project's own rule still wins in that project."
                wide
            >
                {config.isError && config.data === undefined ? (
                    <ReadError read={config} />
                ) : (
                    <>
                        {config.isError && <ReadError read={config} className="px-0" />}
                        <NoticePicker action="triggered" label="Notice" config={config.data} />
                    </>
                )}
            </Setting>
        </>
    );
}

interface TriggerTaskProps {
    /** The keyboard comes here when this button takes the place of the other one. */
    focus: boolean;
    /** The write went through; the row changes once the triggers read says so. */
    onDone: () => void;
}

/**
 * A write of the daemon task (triggersInstall or triggersUninstall). It ends when the triggers read says the new state,
 * so a button keeps its progress until the row changes, and a refused write leaves the row as it was.
 */
async function writeTriggerTask(
    client: QueryClient,
    method: "triggersInstall" | "triggersUninstall",
    onDone: () => void
): Promise<void> {
    await writeWork(client, method, { params: {} });
    onDone();
    await client.refetchQueries({ queryKey: workQuery("triggers", {}).queryKey });
}

/** A Mac without the daemon task: Install, with the command kept beside it for a terminal, and a failure in place. */
function TriggerInstall({ focus, onDone }: TriggerTaskProps) {
    const client = useQueryClient();
    const install = useMutation({ mutationFn: () => writeTriggerTask(client, "triggersInstall", onDone) });
    const button = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (focus) {
            button.current?.focus();
        }
    }, [focus]);

    return (
        <div className="flex flex-col gap-1" data-triggers-task="missing">
            <div className="flex flex-wrap items-center gap-3">
                <Button
                    ref={button}
                    size="sm"
                    onClick={() => {
                        // A second press while the install runs starts nothing; the button keeps the keyboard focus.
                        if (!install.isPending) {
                            install.mutate();
                        }
                    }}
                    aria-disabled={install.isPending}
                    aria-busy={install.isPending}
                    data-triggers-install=""
                >
                    {install.isPending ? "Installing…" : "Install"}
                </Button>
                <CommandLine command={toolCommand("work", "triggers-install")} />
            </div>
            <InlineError error={install.error} typed={false} />
        </div>
    );
}

/**
 * A Mac with the daemon task: a quiet Uninstall that asks in place first (the kit's ConfirmPopover), because the trigger
 * checks and the reminders stop on this Mac. Escape or a press outside cancels; the progress runs on its Uninstall, and
 * a failure stays in the question with its reason and Retry.
 */
function TriggerUninstall({ focus, onDone }: TriggerTaskProps) {
    const client = useQueryClient();
    const holder = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        if (focus) {
            holder.current?.querySelector("button")?.focus();
        }
    }, [focus]);

    return (
        <span ref={holder} className="flex justify-end" data-triggers-task="installed">
            <ConfirmPopover
                tone="neutral"
                align="end"
                title="Uninstall the trigger checks?"
                description="Trigger checks and reminders stop on this Mac until you install them again."
                confirmLabel="Uninstall"
                pendingLabel="Uninstalling"
                successLabel="Uninstalled"
                errorTitle="The trigger checks could not be uninstalled"
                retryLabel="Retry"
                onConfirm={() => writeTriggerTask(client, "triggersUninstall", onDone)}
            >
                Uninstall
            </ConfirmPopover>
        </span>
    );
}
