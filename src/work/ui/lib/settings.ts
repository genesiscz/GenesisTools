/**
 * Every setting of the dashboard, with its default. A feature reads and writes its keys here, so no feature edits
 * another feature's file. The theme is not here: `useDashboardTheme("work")` owns it, as in every dashboard.
 */
import { WORK_VIEWS } from "@app/work/ui/lib/search";
import { createSettingsProvider } from "@genesiscz/utils/ui/settings";
import { z } from "zod";

export const WORK_LOOKS = ["native", "vitrinka"] as const;
export const WORK_DENSITIES = ["compact", "comfortable"] as const;
export const DETAIL_PLACEMENTS = ["drawer", "page", "modal"] as const;
export const BOARD_CARD_FIELDS = ["type", "ref", "severity", "worker", "tags", "due", "parent", "progress"] as const;
export const GRID_COLUMNS = [
    "type",
    "ref",
    "title",
    "state",
    "severity",
    "worker",
    "for",
    "tags",
    "progress",
    "due",
    "updated",
] as const;

const savedViewSchema = z.object({
    name: z.string().min(1),
    /** Absent: the view works in every project. */
    project: z.string().optional(),
    /** The search part of a workspace URL. */
    search: z.string(),
});

const settingsSchema = z.object({
    /** The colours of the vitrinka components: the theme's tokens, or vitrinka's own palette. */
    look: z.enum(WORK_LOOKS).catch("native"),
    /** Row height: 32 px or 40 px. */
    density: z.enum(WORK_DENSITIES).catch("compact"),
    /** The view a project opens in when its URL names none. */
    defaultView: z.enum(WORK_VIEWS).catch("tree"),
    /** Where an item's detail opens. */
    detailPlacement: z.enum(DETAIL_PLACEMENTS).catch("drawer"),
    /** Show done and dropped items when the URL does not say. */
    showClosed: z.boolean().catch(false),
    /** How many levels of the tree are open at first. */
    treeOpenLevels: z.number().int().min(0).max(8).catch(2),
    /** A quiet toast when another session or the CLI changes an item on screen. */
    toastOnRemoteChange: z.boolean().catch(true),
    /** Ask before an item is dropped. */
    confirmDrop: z.boolean().catch(true),
    boardCardFields: z
        .array(z.enum(BOARD_CARD_FIELDS))
        .catch(["type", "ref", "severity", "worker", "parent", "progress"]),
    /** The visible grid columns, in order. */
    gridColumns: z
        .array(z.enum(GRID_COLUMNS))
        // Severity and due are a click away under Columns: few items have one, and the title needs the width.
        .catch(["type", "ref", "title", "state", "worker", "tags", "progress", "updated"]),
    savedViews: z.array(savedViewSchema).catch([]),
});

export type WorkUiSettings = z.output<typeof settingsSchema>;
export type SavedView = z.output<typeof savedViewSchema>;

function parseSettings(raw: unknown): WorkUiSettings {
    return settingsSchema.parse(typeof raw === "object" && raw !== null ? raw : {});
}

export const WORK_SETTINGS_DEFAULTS: WorkUiSettings = parseSettings({});

const provider = createSettingsProvider<WorkUiSettings>({
    displayName: "WorkSettings",
    storageKey: "gt-work-ui-settings",
    defaults: WORK_SETTINGS_DEFAULTS,
    parse: parseSettings,
    onChange: (settings) => {
        if (typeof document === "undefined") {
            return;
        }

        document.documentElement.dataset.look = settings.look;
        document.documentElement.dataset.density = settings.density;
    },
});

export const WorkSettingsProvider = provider.Provider;
export const useWorkSettings = provider.useSettings;
