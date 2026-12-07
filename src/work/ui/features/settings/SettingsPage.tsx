import { LoadingRows } from "@app/work/ui/components/notes";
import { parseWorkSearch, WORK_VIEWS, type WorkSearch, type WorkView } from "@app/work/ui/lib/search";
import {
    BOARD_CARD_FIELDS,
    DETAIL_PLACEMENTS,
    GRID_COLUMNS,
    type SavedView,
    useWorkSettings,
    WORK_DENSITIES,
    WORK_LOOKS,
    WORK_SETTINGS_DEFAULTS,
    type WorkUiSettings,
} from "@app/work/ui/lib/settings";
import { ChipGroup } from "@genesiscz/utils/ui/arc/chip-group/chip-group";
import SegmentedControl from "@genesiscz/utils/ui/arc/segmented-control/segmented-control";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import type { DashboardThemeName } from "@genesiscz/utils/ui/dashboards";
import { DASHBOARD_THEMES, useDashboardTheme } from "@genesiscz/utils/ui/theme/dashboard-theme";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { ClientOnly, defaultParseSearch, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

const THEME_LABEL: Record<DashboardThemeName, string> = {
    native: "Native",
    cyberpunk: "Cyberpunk",
    "gold-bento": "Gold bento",
};

const LOOK_LABEL: Record<WorkUiSettings["look"], string> = { native: "Theme colours", vitrinka: "Vitrinka" };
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

const COLUMN_LABEL: Record<(typeof GRID_COLUMNS)[number], string> = {
    type: "Type",
    ref: "Ref",
    title: "Title",
    state: "State",
    severity: "Severity",
    worker: "Worker",
    for: "For",
    tags: "Tags",
    progress: "Progress",
    due: "Due",
    updated: "Updated",
};

/** The grid always shows the title, so it is not one of the choices. */
const COLUMN_CHOICES = GRID_COLUMNS.filter((column) => column !== "title");

const TREE_LEVELS = ["0", "1", "2", "3", "4", "5", "6", "7", "8"] as const;

/**
 * Settings that no view reads yet. They are stored and survive a reload; the line says so until a view reads
 * them, and the package that wires one removes it here.
 */
const NOT_READ_YET: ReadonlySet<keyof WorkUiSettings> = new Set<keyof WorkUiSettings>([
    "showClosed",
    "toastOnRemoteChange",
]);

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
    return (list as readonly string[]).includes(value);
}

/**
 * The picked values in the order the setting keeps: the ones that stay keep their place (the grid reorders its
 * columns itself), a new one goes to the end.
 */
function keepOrder<T extends string>(current: readonly T[], picked: readonly string[], list: readonly T[]): T[] {
    const kept = current.filter((value) => picked.includes(value));
    const added = picked.filter((value): value is T => isOneOf(list, value) && !kept.includes(value));
    return [...kept, ...added];
}

/** Every setting of the dashboard, each with what it changes. They live in this browser. */
export function SettingsPage() {
    const { settings, updateSettings } = useWorkSettings();

    return (
        <div className="flex flex-col pb-12" data-settings>
            <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Settings</h1>
                <p className="text-[0.8125rem] text-muted-foreground">Kept in this browser. A change shows at once.</p>
                <Button
                    variant="quiet"
                    size="sm"
                    className="ml-auto"
                    onClick={() => updateSettings({ ...WORK_SETTINGS_DEFAULTS, savedViews: settings.savedViews })}
                >
                    Reset to defaults
                </Button>
            </header>
            {/* The settings live in this browser and the server renders the defaults. A control whose only
                difference is an attribute (the checked segment) is not patched by hydration, so the controls
                render in the browser only. */}
            <ClientOnly fallback={<LoadingRows />}>
                <SettingsGroups />
            </ClientOnly>
        </div>
    );
}

function SettingsGroups() {
    const { settings, updateSettings } = useWorkSettings();
    const theme = useDashboardTheme("work");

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
                    label="Component colours"
                    detail="The board, rows and bars take the theme's colours, or keep vitrinka's own palette."
                >
                    <Choice
                        label="Component colours"
                        list={WORK_LOOKS}
                        labels={LOOK_LABEL}
                        value={settings.look}
                        onChange={(look) => updateSettings({ look })}
                    />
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
                        value={settings.density}
                        onChange={(density) => updateSettings({ density })}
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
                    detail="How many levels of the tree are open when a project loads. 0 shows the tops only."
                >
                    <Choice
                        label="Tree opens"
                        list={TREE_LEVELS}
                        value={TREE_LEVELS.find((level) => level === String(settings.treeOpenLevels)) ?? "2"}
                        onChange={(level) => updateSettings({ treeOpenLevels: Number(level) })}
                    />
                </Setting>
                <Setting
                    name="showClosed"
                    label="Show closed items"
                    detail="Done and dropped items show when the address does not say."
                >
                    <Switch
                        aria-label="Show closed items"
                        checked={settings.showClosed}
                        onCheckedChange={(showClosed) => updateSettings({ showClosed })}
                    />
                </Setting>
            </Group>

            <Group title="Board and grid">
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
                <Setting
                    name="gridColumns"
                    label="Grid columns"
                    detail="The columns of the tree and the list. The title always shows; drag a column head to reorder."
                    wide
                >
                    <ChipGroup
                        label="Grid columns"
                        options={COLUMN_CHOICES.map((value) => ({ value, label: COLUMN_LABEL[value] }))}
                        value={settings.gridColumns}
                        onValueChange={(picked) =>
                            updateSettings({
                                gridColumns: keepOrder(settings.gridColumns, [...picked, "title"], GRID_COLUMNS),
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
