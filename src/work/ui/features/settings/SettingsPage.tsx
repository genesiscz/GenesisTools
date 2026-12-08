import { LoadingRows } from "@app/work/ui/components/notes";
import { COLUMN_LABEL } from "@app/work/ui/features/grid/columns";
import { COLUMN_ORDER_HELP, ColumnList, GROUP_LABEL } from "@app/work/ui/features/grid/GridToolbar";
import { ALL_PROJECTS_SCOPE } from "@app/work/ui/features/grid/GridView";
import { columnStates, shownColumns, sortingOf, sortParam, sortWords } from "@app/work/ui/features/grid/rows";
import { workQuery } from "@app/work/ui/lib/hooks";
import { parseWorkSearch, WORK_GROUPS, WORK_VIEWS, type WorkSearch, type WorkView } from "@app/work/ui/lib/search";
import {
    BOARD_CARD_FIELDS,
    DETAIL_PLACEMENTS,
    parseSettingsDoc,
    type SavedView,
    type SettingsScope,
    useWorkSettings,
    type WebSettings,
    type WebSettingsDoc,
    WORK_DENSITIES,
    WORK_LOOKS,
    WORK_SETTINGS_DEFAULTS,
    type WorkUiSettings,
    workSettingsStore,
} from "@app/work/ui/lib/settings";
import { pushUndo } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import { ChipGroup } from "@genesiscz/utils/ui/arc/chip-group/chip-group";
import SegmentedControl from "@genesiscz/utils/ui/arc/segmented-control/segmented-control";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import type { DashboardThemeName } from "@genesiscz/utils/ui/dashboards";
import { DASHBOARD_THEMES, useDashboardTheme } from "@genesiscz/utils/ui/theme/dashboard-theme";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { useQuery } from "@tanstack/react-query";
import { ClientOnly, defaultParseSearch, Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";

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

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
    return (list as readonly string[]).includes(value);
}

/**
 * The picked values in the order the setting keeps: the ones that stay keep their place, a new one goes to the end.
 */
function keepOrder<T extends string>(current: readonly T[], picked: readonly string[], list: readonly T[]): T[] {
    const kept = current.filter((value) => picked.includes(value));
    const added = picked.filter((value): value is T => isOneOf(list, value) && !kept.includes(value));
    return [...kept, ...added];
}

/** The whole settings document as the store holds it, for export and for an undo of a reset. */
function useSettingsDoc(): { doc: WebSettingsDoc; source: "local" | "server" } {
    const store = workSettingsStore();
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);
    return { doc: state.doc, source: state.source };
}

/** Writes a whole document: the global settings, then each project's overrides. */
async function writeDoc(doc: WebSettingsDoc): Promise<void> {
    const store = workSettingsStore();
    await store.update(doc.global, "global");

    for (const [project, overrides] of Object.entries(doc.projects)) {
        await store.update(overrides, "project", project);
    }
}

/** Every setting of the dashboard, each with what it changes. They live in the work store on this machine. */
export function SettingsPage() {
    const { doc, source } = useSettingsDoc();
    const [confirming, setConfirming] = useState(false);
    const [importNote, setImportNote] = useState<string>();
    const fileRef = useRef<HTMLInputElement>(null);

    const reset = (): void => {
        const before = doc;
        setConfirming(false);
        void workSettingsStore().update({ ...WORK_SETTINGS_DEFAULTS, savedViews: doc.global.savedViews }, "global");
        // A reset can be taken back (W2-47); the saved views stay either way.
        pushUndo({
            label: "Settings reset to the defaults; saved views kept",
            undo: () => writeDoc(before),
        });
    };

    const exportDoc = (): void => {
        const blob = new Blob([SafeJSON.stringify({ key: "web.settings", value: doc }, null, 2)], {
            type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "work-web-settings.json";
        link.click();
        URL.revokeObjectURL(url);
    };

    const importDoc = async (file: File): Promise<void> => {
        try {
            const raw: unknown = SafeJSON.parse(await file.text());
            const value = typeof raw === "object" && raw !== null && "value" in raw ? raw.value : raw;
            const next = parseSettingsDoc(value);
            const before = doc;
            await writeDoc(next);
            pushUndo({ label: `Settings read from ${file.name}`, undo: () => writeDoc(before) });
            setImportNote(`Read from ${file.name}.`);
        } catch (error) {
            console.debug("[work] the settings file could not be read", error);
            setImportNote(`${file.name} is not a settings file this dashboard wrote.`);
        }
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
                    <Button variant="quiet" size="sm" onClick={exportDoc}>
                        Export
                    </Button>
                    <Button variant="quiet" size="sm" onClick={() => fileRef.current?.click()}>
                        Import
                    </Button>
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
                            <Button variant="danger" size="sm" onClick={reset}>
                                Reset
                            </Button>
                        </span>
                    ) : (
                        <Button variant="quiet" size="sm" onClick={() => setConfirming(true)}>
                            Reset to defaults
                        </Button>
                    )}
                </span>
                {importNote !== undefined && (
                    <p className="w-full text-[0.75rem] text-muted-foreground" role="status">
                        {importNote}
                    </p>
                )}
            </header>
            {/* The settings live in the store and the browser, and the server renders the defaults. A control whose
                only difference is an attribute (the checked segment) is not patched by hydration, so the controls
                render in the browser only. */}
            <ClientOnly fallback={<LoadingRows />}>
                <SettingsGroups />
            </ClientOnly>
        </div>
    );
}

/** The scope the grid settings are written to: every project, one project, or the page across projects. */
const EVERYWHERE = "";

function SettingsGroups() {
    const { settings, updateSettings } = useWorkSettings();
    const theme = useDashboardTheme("work");
    const projects = useQuery(workQuery("projects", {}));
    const { doc } = useSettingsDoc();
    const [scope, setScope] = useState(EVERYWHERE);
    const scoped = useWorkSettings(scope === EVERYWHERE ? undefined : scope);
    const scopedSettings = scoped.settings;
    const own = scope === EVERYWHERE ? undefined : doc.projects[scope];
    const writeScoped = (patch: Partial<WebSettings>): void => {
        const where: SettingsScope = scope === EVERYWHERE ? "global" : "project";
        scoped[1](patch, where);
    };
    const states = columnStates(scopedSettings.columns, scopedSettings.gridColumns, WORK_SETTINGS_DEFAULTS.columns);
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
                                // Writing the global values over the own ones makes the scope follow them again.
                                const back: Partial<WebSettings> = {};

                                for (const key of Object.keys(own) as (keyof WebSettings)[]) {
                                    Object.assign(back, { [key]: doc.global[key] });
                                }

                                writeScoped(back);
                            }}
                        >
                            Follow the settings for every project again
                        </button>
                    </p>
                )}
                <Setting name="columns" label="Columns" detail={COLUMN_ORDER_HELP} wide>
                    <div className="max-w-md rounded-md border border-[var(--work-hairline)] p-1">
                        <ColumnList
                            states={states}
                            onChange={(next) => writeScoped({ columns: next, gridColumns: shownColumns(next) })}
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
            </Group>

            <Group title="Board">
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

            <Group title="Saved views">
                <SavedViewRows
                    views={settings.savedViews}
                    onRemove={(gone) =>
                        updateSettings({ savedViews: settings.savedViews.filter((view) => view !== gone) })
                    }
                />
            </Group>
        </>
    );
}

const WORK_SETTING_DETAILS_SORT =
    "How the list sorts when its address names no sort; the first key first. A click on a column head sorts the list for the moment, Shift adds a key.";

const NOT_READ_YET: ReadonlySet<keyof WorkUiSettings> = new Set<keyof WorkUiSettings>([]);

interface ChoiceProps<T extends string> {
    label: string;
    list: readonly T[];
    labels?: Record<T, string>;
    value: T;
    onChange: (value: T) => void;
}

/**
 * One exclusive choice: Arc's segmented control, narrowed back to the setting's own values. The kit's Segmented
 * needs vitrinka's `vt-seg` rules, which the kit snapshot does not carry.
 */
function Choice<T extends string>({ label, list, labels, value, onChange }: ChoiceProps<T>) {
    return (
        <SegmentedControl
            label={label}
            options={list.map((option) => ({ value: option, label: labels?.[option] ?? option }))}
            value={value}
            onValueChange={(next) => {
                if (isOneOf(list, next)) {
                    onChange(next);
                }
            }}
        />
    );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="pt-5" aria-label={title}>
            <h2 className="px-[var(--work-pad-x)] pb-1 text-[0.75rem] font-medium text-muted-foreground">{title}</h2>
            <div className="border-t border-[var(--work-hairline)]">{children}</div>
        </section>
    );
}

interface SettingProps {
    name: keyof WorkUiSettings | "theme";
    label: string;
    detail: string;
    /** The control takes the whole width under the words (a set of chips). */
    wide?: boolean;
    children: ReactNode;
}

function Setting({ name, label, detail, wide = false, children }: SettingProps) {
    const unread = name !== "theme" && NOT_READ_YET.has(name);

    return (
        <div
            className={
                wide
                    ? "flex flex-col gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3"
                    : "flex items-center gap-6 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2.5"
            }
            data-setting={name}
        >
            <div className="min-w-0 flex-1">
                <p className="text-[0.8125rem] leading-5 font-medium">{label}</p>
                <p className="text-[0.75rem] leading-4 text-muted-foreground">
                    {detail}
                    {unread && <span className="work-tone-warn"> No view reads it yet; the choice is kept.</span>}
                </p>
            </div>
            <div className={wide ? "min-w-0" : "flex-none"}>{children}</div>
        </div>
    );
}

/** A stored view's search, read back through the workspace schema, so a key that no longer parses is dropped. */
function viewSearch(view: SavedView): WorkSearch {
    return parseWorkSearch(defaultParseSearch(view.search));
}

/** "state: open, active · type: bug", the filter of a saved view in words. */
function describeSearch(search: WorkSearch): string {
    const parts = Object.entries(search)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
    return parts.length === 0 ? "no filter" : parts.join(" · ");
}

function SavedViewRows({ views, onRemove }: { views: readonly SavedView[]; onRemove: (view: SavedView) => void }) {
    if (views.length === 0) {
        return (
            <p className="px-[var(--work-pad-x)] py-3 text-[0.8125rem] text-muted-foreground">
                No saved view. Filter a project, then save the filter from its bar; it shows here.
            </p>
        );
    }

    return (
        <div className="work-rows">
            {views.map((view) => (
                <div key={`${view.project ?? ""}\u0000${view.name}`} className="work-row" data-saved-view={view.name}>
                    <span className="flex-none font-medium">{view.name}</span>
                    <span className="work-ref min-w-0 flex-1 truncate" title={view.search}>
                        {describeSearch(viewSearch(view))}
                    </span>
                    {view.project === undefined ? (
                        <span className="flex-none text-[0.75rem] text-muted-foreground">Every project</span>
                    ) : (
                        <Link
                            to="/p/$project"
                            params={{ project: view.project }}
                            search={viewSearch(view)}
                            className="work-link flex-none"
                        >
                            Open in {view.project}
                        </Link>
                    )}
                    <Button variant="quiet" size="sm" onClick={() => onRemove(view)}>
                        Remove
                    </Button>
                </div>
            ))}
        </div>
    );
}
