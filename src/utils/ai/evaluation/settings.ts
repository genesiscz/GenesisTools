import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { z } from "zod";
import { DEFAULT_MODEL_ACCESS, MODEL_ACCESS, type ModelAccess } from "../core/model-access";
import { DEFAULT_EVALUATION_PROVIDER, EVALUATION_PROVIDERS } from "./types";

/**
 * Saved Jev defaults. Each key is a flag a caller would otherwise have to pass on every run; an
 * explicit flag always wins, then this file, then the built-in default. They live beside the
 * credentials in `~/.genesis-tools/jev/config.json` under one `settings` object, so a saved
 * default can never be mistaken for an API key.
 */
/**
 * When `control type`, `set` and `hotkey` refuse to run while another app is frontmost: `always` (the
 * default, Martin 2026-10-30), only when an agent runs them (`agents`), or never (`off`). `--steal-focus`
 * lifts it for one call.
 */
export const FOCUS_STEAL_GUARDS = ["always", "agents", "off"] as const;
export type FocusStealGuard = (typeof FOCUS_STEAL_GUARDS)[number];

/** `tools control` saves the shared access policy under its own key, `control.models`. */
export const CONTROL_MODEL_MODES = MODEL_ACCESS;
export type ControlModelMode = ModelAccess;
export const DEFAULT_CONTROL_MODELS: ControlModelMode = DEFAULT_MODEL_ACCESS;

/** Where a run of `control` shows its step and its Stop button. */
export const CONTROL_STATUS_PLACES = ["top", "bottom", "off"] as const;
export type ControlStatusPlace = (typeof CONTROL_STATUS_PLACES)[number];
export const DEFAULT_CONTROL_STATUS: ControlStatusPlace = "top";
/** How long that window stays after the run. */
export const CONTROL_STATUS_STAYS = ["short", "long"] as const;
export type ControlStatusStay = (typeof CONTROL_STATUS_STAYS)[number];
export const DEFAULT_CONTROL_STATUS_STAY: ControlStatusStay = "short";
/** Whether a run of `control` keeps the steps of a goal and does the same goal again without a model. */
export const CONTROL_MEMORY_MODES = ["on", "off"] as const;
export const DEFAULT_CONTROL_MEMORY: (typeof CONTROL_MEMORY_MODES)[number] = "on";
/** Where the kept steps are. Named here because saving `control.memory off` deletes them at once. */
export const CONTROL_PLANS_FILE = { tool: "control", name: "plans.json" } as const;

const controlSettingsSchema = z
    .object({
        models: z.enum(CONTROL_MODEL_MODES),
        privateApps: z.array(z.string().min(1).max(300)).max(200),
        status: z.enum(CONTROL_STATUS_PLACES),
        statusStay: z.enum(CONTROL_STATUS_STAYS),
        memory: z.enum(CONTROL_MEMORY_MODES),
    })
    .partial();
type ControlKey = `control.${keyof z.infer<typeof controlSettingsSchema>}`;

export const jevSettingsSchema = z
    .object({
        provider: z.enum(EVALUATION_PROVIDERS),
        scope: z.enum(["auto", "window", "chrome"]),
        menus: z.enum(["on", "off"]),
        stt: z.string().trim().min(1),
        language: z.string().trim().min(1),
        gate: z.number().gt(0).lte(1),
        maxSeconds: z.number().int().positive(),
        cursorOverlay: z.enum(["on", "off"]),
        focusStealGuard: z.enum(FOCUS_STEAL_GUARDS),
        confirmRisk: z.enum(["off", "medium", "high"]),
        narrowAt: z.number().int().positive(),
        speak: z.enum(["off", "decisions", "all"]),
        historyDepth: z.number().int().nonnegative(),
        browser: z.object({ port: z.number().int().positive() }).partial(),
        control: controlSettingsSchema,
    })
    .partial();

export type JevSettings = z.infer<typeof jevSettingsSchema>;
/** A settable path. Nested groups are addressed with a dot, as in `browser.port`. */
export type JevSettingKey = Exclude<keyof JevSettings, "browser" | "control"> | "browser.port" | ControlKey;

export interface SettingSpec {
    key: JevSettingKey;
    describe: string;
    /** Closed value set, or undefined for a free value. */
    values?: readonly string[];
    /** What applies when nothing is saved and no flag is passed. */
    fallback: string;
}

export const JEV_SETTINGS: readonly SettingSpec[] = [
    {
        key: "provider",
        describe: "Evaluation provider for every paid Jev call",
        values: EVALUATION_PROVIDERS,
        fallback: DEFAULT_EVALUATION_PROVIDER,
    },
    {
        key: "scope",
        describe: "listen AX scope; auto observes the whole window and narrows only if it overflows",
        values: ["auto", "window", "chrome"],
        fallback: "auto",
    },
    { key: "menus", describe: "listen offers the app's menu bar items", values: ["on", "off"], fallback: "on" },
    { key: "stt", describe: "listen speech-to-text provider", fallback: "deepgram" },
    { key: "language", describe: "listen STT languages, comma separated (e.g. cs,en)", fallback: "auto" },
    { key: "gate", describe: "listen admission probability", fallback: "0.8" },
    {
        key: "confirmRisk",
        describe: "require a spoken confirmation at or above this risk, whatever the probability",
        values: ["off", "medium", "high"],
        fallback: "off",
    },
    {
        key: "narrowAt",
        describe: "how many candidates make a screen ambiguous enough to offer the narrowing rows",
        fallback: "25",
    },
    {
        key: "speak",
        describe: "say the chosen label aloud: off, on every decision, or on everything",
        values: ["off", "decisions", "all"],
        fallback: "off",
    },
    {
        key: "historyDepth",
        describe: "how many past asks travel with each choice; higher resolves 'the third one'",
        fallback: "5",
    },
    {
        key: "browser.port",
        describe: "CDP port for the browser surface, so a non-default browser needs no --port",
        fallback: "9222",
    },
    {
        key: "control.models",
        describe: "Only 'all' allows API charges",
        values: CONTROL_MODEL_MODES,
        fallback: DEFAULT_CONTROL_MODELS,
    },
    {
        key: "control.privateApps",
        describe:
            "apps whose windows never go to a model outside this Mac, separated by commas; an empty text means none",
        fallback: "password managers",
    },
    {
        key: "control.status",
        describe: "the small window with the current step and a Stop button, for a drive longer than 0.7 s",
        values: CONTROL_STATUS_PLACES,
        fallback: DEFAULT_CONTROL_STATUS,
    },
    {
        key: "control.statusStay",
        describe: "how long that window stays: short is 1.5 s, and 4 s after a problem; long is 5 s and 15 s",
        values: CONTROL_STATUS_STAYS,
        fallback: DEFAULT_CONTROL_STATUS_STAY,
    },
    {
        key: "control.memory",
        describe: "keep the steps of a goal and do it again without a model; off also deletes what was kept",
        values: CONTROL_MEMORY_MODES,
        fallback: DEFAULT_CONTROL_MEMORY,
    },
    {
        key: "cursorOverlay",
        describe: "draw the cursor overlay where an act landed, so a watching human sees it",
        values: ["on", "off"],
        fallback: "on",
    },
    {
        key: "focusStealGuard",
        describe:
            "control type/set/hotkey refuse while another app is frontmost: always, only under an agent, or off; --steal-focus lifts it once",
        values: FOCUS_STEAL_GUARDS,
        fallback: "always",
    },
    { key: "maxSeconds", describe: "listen session budget in seconds", fallback: "60" },
];

const NUMERIC: ReadonlySet<JevSettingKey> = new Set<JevSettingKey>([
    "gate",
    "maxSeconds",
    "narrowAt",
    "historyDepth",
    "browser.port",
]);

const isControlKey = (key: JevSettingKey): key is ControlKey => key.startsWith("control.");
const controlFields = controlSettingsSchema.keyof();
const controlField = (key: ControlKey) => controlFields.parse(key.slice("control.".length));

/** Reads a dotted path out of the settings object; `undefined` when nothing is saved there. */
export function settingAt(settings: JevSettings, key: JevSettingKey): string | number | undefined {
    if (key === "browser.port") {
        return settings.browser?.port;
    }

    if (isControlKey(key)) {
        const field = controlField(key);
        const value = settings.control?.[field];
        return Array.isArray(value) ? value.join(", ") : value;
    }
    return settings[key];
}

function withSetting(settings: JevSettings, key: JevSettingKey, value: string | number): JevSettings {
    if (key === "browser.port") {
        return { ...settings, browser: { ...settings.browser, port: Number(value) } };
    }

    if (isControlKey(key)) {
        const field = controlField(key);
        const list = () =>
            String(value)
                .split(",")
                .map((entry) => entry.trim())
                .filter(Boolean);
        const saved = controlSettingsSchema.parse({ [field]: field === "privateApps" ? list() : value });
        return { ...settings, control: { ...settings.control, ...saved } };
    }
    return { ...settings, [key]: value };
}

function withoutSetting(settings: JevSettings, key: JevSettingKey): JevSettings {
    if (key === "browser.port") {
        const browser = { ...settings.browser };
        delete browser.port;
        return Object.keys(browser).length === 0 ? omit(settings, "browser") : { ...settings, browser };
    }

    if (isControlKey(key)) {
        const field = controlField(key);
        const control = { ...settings.control };
        delete control[field];
        return Object.keys(control).length === 0 ? omit(settings, "control") : { ...settings, control };
    }
    return omit(settings, key);
}

function omit(settings: JevSettings, key: keyof JevSettings): JevSettings {
    const next = { ...settings };
    delete next[key];
    return next;
}

function settingsStore(): Storage {
    return new Storage("jev", { configFileMode: 0o600 });
}

let cache: JevSettings | null = null;

async function readSavedSettings(storage: Storage) {
    const config = await storage.getConfig<{ settings?: unknown }>();
    return jevSettingsSchema.safeParse(config?.settings === undefined ? {} : config.settings);
}

/** Read and cache the saved settings. Safe to call repeatedly; settings that fail the schema yield defaults. */
export async function loadJevSettings(): Promise<JevSettings> {
    const storage = settingsStore();
    const parsed = await readSavedSettings(storage);
    if (!parsed.success) {
        logger.warn(
            { file: storage.getConfigPath(), issues: parsed.error.issues.map((issue) => issue.path.join(".")) },
            "Ignoring invalid saved Jev settings"
        );
        cache = {};
        return cache;
    }

    cache = parsed.data;
    return cache;
}

/**
 * Settings that fail the schema throw instead of reading as `{}`. For a write: it saves the whole `settings`
 * object, so `{}` plus one key would erase every other saved one. For a refusal: a default would drop it.
 */
export async function loadJevSettingsStrict(): Promise<JevSettings> {
    const storage = settingsStore();
    const parsed = await readSavedSettings(storage);

    if (!parsed.success) {
        const keys = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
        throw new Error(
            `The saved Jev settings in ${storage.getConfigPath()} fail the schema (${keys}), so the file was left ` +
                "untouched. Fix or remove those keys, then retry."
        );
    }

    return parsed.data;
}

/**
 * The settings loaded so far. Synchronous on purpose: `selectedProvider` runs inside commander's
 * option resolution, and the CLI preloads through `loadJevSettings` in its preAction hook.
 */
export function savedJevSettings(): JevSettings {
    return cache ?? {};
}

export async function setJevSetting(key: JevSettingKey, raw: string): Promise<JevSettings> {
    const value = NUMERIC.has(key) ? Number(raw) : raw;
    const next = jevSettingsSchema.parse(withSetting(await loadJevSettingsStrict(), key, value));
    await settingsStore().setConfigValue("settings", next);
    cache = next;
    if (key === "control.memory" && value === "off") {
        await new Storage(CONTROL_PLANS_FILE.tool).deleteCacheFile(CONTROL_PLANS_FILE.name);
    }

    logger.debug({ key }, "Saved a Jev setting");
    return next;
}

export async function unsetJevSetting(key: JevSettingKey): Promise<JevSettings> {
    const current = withoutSetting(await loadJevSettingsStrict(), key);
    await settingsStore().setConfigValue("settings", current);
    cache = current;
    logger.debug({ key }, "Cleared a Jev setting");
    return current;
}

export function jevSettingsPath(): string {
    return settingsStore().getConfigPath();
}

export function parseSettingKey(raw: string): JevSettingKey | null {
    return JEV_SETTINGS.find((spec) => spec.key === raw)?.key ?? null;
}
