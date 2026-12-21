import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    ENGINE_AFTER_RECORDING,
    ENGINE_ON_BATTERY,
    type MeetingsConfig,
    type MeetingsConfigStore,
    UnknownProjectError,
} from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { applyConfigEdits } from "../config-edit";
import {
    ENGINE_SETTING_KEYS,
    type EngineSettingKey,
    type EngineSettingRow,
    type EngineSettingsReport,
} from "./settings-schema";

const { log } = logger.scoped("meetings-engine-jobs");

type AfterRecording = (typeof ENGINE_AFTER_RECORDING)[number];
type OnBattery = (typeof ENGINE_ON_BATTERY)[number];

/** Where a value came from: the meeting's project, the global setting, or the default of the code. */
export type EngineRunSource = "project" | "global" | "default";

export interface EngineRunChoice<T> {
    readonly value: T;
    readonly from: EngineRunSource;
    /** A saved value this version does not know; `value` runs in its place. */
    readonly unknown?: string;
}

export interface ResolvedEngineRun {
    readonly afterRecording: EngineRunChoice<AfterRecording>;
    readonly onBattery: EngineRunChoice<OnBattery>;
}

interface EngineConfig {
    readonly global: Pick<MeetingsConfig["global"], "engine">;
    readonly projects: MeetingsConfig["projects"];
}

export const ENGINE_RUN_DEFAULTS = { afterRecording: "guess", onBattery: "wait" } as const;

/** One key: the project's value, else the global one, else the default. An unknown value runs as the careful choice. */
function choose<T extends string>(
    saved: { project?: string; global?: string },
    options: { values: readonly T[]; fallback: T; whenUnknown: T }
): EngineRunChoice<T> {
    const from = saved.project !== undefined ? "project" : "global";
    const given = saved.project ?? saved.global;

    if (given === undefined) {
        return { value: options.fallback, from: "default" };
    }

    const known = options.values.find((value) => value === given);

    if (known !== undefined) {
        return { value: known, from };
    }

    log.warn({ given, from, whenUnknown: options.whenUnknown }, "a saved engine setting is unknown to this version");
    return { value: options.whenUnknown, from, unknown: given };
}

/**
 * The one rule for the engine's run after a recording, used by the end of a recording, the service and every command:
 * the meeting's project, else `global.engine`, else `ENGINE_RUN_DEFAULTS`. Each key resolves on its own.
 */
export function resolveEngineRun(input: {
    record: Pick<MeetingRecord, "project">;
    config: EngineConfig;
}): ResolvedEngineRun {
    const { config, record } = input;
    const project = record.project ? config.projects[record.project]?.engine : undefined;
    const global = config.global.engine;
    const resolved = {
        afterRecording: choose(
            { project: project?.afterRecording, global: global.afterRecording },
            { values: ENGINE_AFTER_RECORDING, fallback: ENGINE_RUN_DEFAULTS.afterRecording, whenUnknown: "off" }
        ),
        onBattery: choose(
            { project: project?.onBattery, global: global.onBattery },
            { values: ENGINE_ON_BATTERY, fallback: ENGINE_RUN_DEFAULTS.onBattery, whenUnknown: "wait" }
        ),
    };
    log.debug({ project: record.project, resolved }, "engine run after a recording resolved");
    return resolved;
}

interface Words {
    readonly title: string;
    readonly description: string;
}

/** What each choice means to a person; every door shows these words, and Swift holds none of them. */
const SETTINGS = {
    "engine.afterRecording": {
        title: "After a recording",
        description: "What the engine does by itself when a recording ends.",
        name: "afterRecording",
        choices: {
            guess: {
                title: "Make guesses",
                description: "It writes suggestions for speakers and misheard terms. It applies none of them.",
            },
            off: { title: "Do nothing", description: "The engine works on a meeting only when you ask for it." },
        } satisfies Record<AfterRecording, Words>,
    },
    "engine.onBattery": {
        title: "On battery",
        description: "Whether that work waits for the power adapter. Work you start yourself never waits.",
        name: "onBattery",
        choices: {
            wait: { title: "Wait for power", description: "The work starts when the Mac is on the power adapter." },
            run: { title: "Work on battery too", description: "The work starts at once and uses the battery." },
        } satisfies Record<OnBattery, Words>,
    },
} as const satisfies Record<
    EngineSettingKey,
    Words & { name: keyof ResolvedEngineRun; choices: Record<string, Words> }
>;

/**
 * `meetings jobs settings` for every door: each setting with its words, the value that runs, where it came from, what
 * each level saves and the values to pick from. A project named by hand must exist, so a typo never reads as
 * "nothing saved".
 */
export async function engineSettings(options: {
    config: MeetingsConfigStore;
    record?: Pick<MeetingRecord, "project">;
    project?: string;
}): Promise<EngineSettingsReport> {
    const { record } = options;

    if (record && options.project !== undefined) {
        throw new Error("Name a meeting or a project, not both: a meeting runs its project's settings.");
    }

    const config = await options.config.read();
    refuseUnknownProject(config, options.project);
    const project = record ? record.project : options.project;
    const resolved = resolveEngineRun({ record: { project }, config });
    const settings = ENGINE_SETTING_KEYS.map((key): EngineSettingRow => {
        const { name, choices, title, description } = SETTINGS[key];
        const own = project ? config.projects[project]?.engine?.[name] : undefined;
        const shared = config.global.engine[name];
        return {
            key,
            title,
            description,
            ...resolved[name],
            saved: { ...(own ? { project: own } : {}), ...(shared ? { global: shared } : {}) },
            fallback: ENGINE_RUN_DEFAULTS[name],
            choices: Object.entries<Words>(choices).map(([id, words]) => ({ id, ...words })),
        };
    });
    return { ...(project ? { project } : {}), settings };
}

function refuseUnknownProject(config: EngineConfig, project: string | undefined): void {
    if (project !== undefined && !Object.hasOwn(config.projects, project)) {
        throw new UnknownProjectError(
            project,
            `No project ${project}. The known ones: ${Object.keys(config.projects).join(", ") || "none"}`
        );
    }
}

/** A key as a person types it: whole (`engine.onBattery`) or its last word (`onBattery`). */
export function parseEngineSettingKey(given: string): EngineSettingKey {
    const key = ENGINE_SETTING_KEYS.find((known) => known === given || SETTINGS[known].name === given);

    if (!key) {
        throw new Error(`Unknown setting "${given}". The settings: ${ENGINE_SETTING_KEYS.join(", ")}.`);
    }

    return key;
}

/**
 * `meetings jobs set <key> [value]` for every door: saves one key on the global level or on a project, or removes it
 * (`clear`), so the next level applies. The value is checked against the choices this version knows.
 */
export async function setEngineSetting(options: {
    config: MeetingsConfigStore;
    key: EngineSettingKey;
    value?: string;
    clear?: boolean;
    project?: string;
}): Promise<EngineSettingsReport> {
    const { config, key, project, clear } = options;
    const value = options.value?.trim();
    const { choices, name } = SETTINGS[key];
    const known = Object.keys(choices).join(", ");

    if (Boolean(value) === Boolean(clear)) {
        throw new Error(`Give a value (${known}) or clear the setting, one of the two.`);
    }

    if (value && !Object.hasOwn(choices, value)) {
        throw new Error(`Unknown value "${value}" for ${key}. The values: ${known}.`);
    }

    refuseUnknownProject(await config.read(), project);
    const path = SafeJSON.stringify([...(project ? ["projects", project] : ["global"]), "engine", name], {
        strict: true,
    });
    await applyConfigEdits(config, [value ? { path, value } : { path, unset: true }]);
    log.debug({ key, project, value }, "saved an engine setting");
    return engineSettings({ config, ...(project ? { project } : {}) });
}
