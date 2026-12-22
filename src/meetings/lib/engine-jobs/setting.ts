import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    ENGINE_AFTER_ANSWERS,
    ENGINE_AFTER_FINISH,
    ENGINE_AFTER_RECORDING,
    ENGINE_ON_BATTERY,
    type MeetingsConfig,
    type MeetingsConfigStore,
} from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { applyConfigEdits } from "../config-edit";
import {
    choiceRows,
    chooseSetting,
    type Resolved,
    refuseUnknownProject,
    type SettingWords,
    shownLevels,
} from "../settings/levels";
import {
    ENGINE_SETTING_KEYS,
    type EngineSettingKey,
    type EngineSettingRow,
    type EngineSettingsReport,
} from "./settings-schema";

const { log } = logger.scoped("meetings-engine-jobs");

type AfterRecording = (typeof ENGINE_AFTER_RECORDING)[number];
type AfterAnswers = (typeof ENGINE_AFTER_ANSWERS)[number];
type OnBattery = (typeof ENGINE_ON_BATTERY)[number];
type AfterFinish = (typeof ENGINE_AFTER_FINISH)[number];

export interface ResolvedEngineRun {
    readonly afterRecording: Resolved<AfterRecording>;
    readonly afterAnswers: Resolved<AfterAnswers>;
    readonly onBattery: Resolved<OnBattery>;
    readonly afterFinish: Resolved<AfterFinish>;
}

interface EngineConfig {
    readonly global: Pick<MeetingsConfig["global"], "engine">;
    readonly projects: MeetingsConfig["projects"];
}

export const ENGINE_RUN_DEFAULTS = {
    afterRecording: "guess",
    afterAnswers: "guess",
    onBattery: "wait",
    afterFinish: "off",
} as const;

/**
 * The one rule for what the engine does by itself, used by the end of a recording, the service and every command:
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
        afterRecording: chooseSetting(
            "engine.afterRecording",
            { project: project?.afterRecording, global: global.afterRecording },
            { values: ENGINE_AFTER_RECORDING, fallback: ENGINE_RUN_DEFAULTS.afterRecording, whenUnknown: "off" }
        ),
        afterAnswers: chooseSetting(
            "engine.afterAnswers",
            { project: project?.afterAnswers, global: global.afterAnswers },
            { values: ENGINE_AFTER_ANSWERS, fallback: ENGINE_RUN_DEFAULTS.afterAnswers, whenUnknown: "off" }
        ),
        onBattery: chooseSetting(
            "engine.onBattery",
            { project: project?.onBattery, global: global.onBattery },
            { values: ENGINE_ON_BATTERY, fallback: ENGINE_RUN_DEFAULTS.onBattery, whenUnknown: "wait" }
        ),
        afterFinish: chooseSetting(
            "engine.afterFinish",
            { project: project?.afterFinish, global: global.afterFinish },
            { values: ENGINE_AFTER_FINISH, fallback: ENGINE_RUN_DEFAULTS.afterFinish, whenUnknown: "off" }
        ),
    };
    log.debug({ project: record.project, resolved }, "engine settings resolved");
    return resolved;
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
        } satisfies Record<AfterRecording, SettingWords>,
    },
    "engine.afterAnswers": {
        title: "After your answers",
        description: "What the engine does by itself after you say who speaks.",
        name: "afterAnswers",
        choices: {
            guess: {
                title: "Guess the other lines again",
                description:
                    "It starts a minute after your last answer, or when the round ends. It uses the voices it already heard and asks no model.",
            },
            off: { title: "Do nothing", description: "The other lines keep their guess until you ask for a run." },
        } satisfies Record<AfterAnswers, SettingWords>,
    },
    "engine.onBattery": {
        title: "On battery",
        description: "Whether that work waits for the power adapter. Work you start yourself never waits.",
        name: "onBattery",
        choices: {
            wait: { title: "Wait for power", description: "The work starts when the Mac is on the power adapter." },
            run: { title: "Work on battery too", description: "The work starts at once and uses the battery." },
        } satisfies Record<OnBattery, SettingWords>,
    },
    "engine.afterFinish": {
        title: "After an automatic finish",
        description: "What happens by itself when a meeting is finished in automatic mode.",
        name: "afterFinish",
        choices: {
            off: { title: "Do nothing", description: "A summary is made only when you ask for it." },
            summary: {
                title: "Make a summary",
                description:
                    "It sends the transcript to the model your model settings allow, and saves decisions, asks and open questions.",
            },
        } satisfies Record<AfterFinish, SettingWords>,
    },
} as const satisfies Record<
    EngineSettingKey,
    SettingWords & { name: keyof ResolvedEngineRun; choices: Record<string, SettingWords> }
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
        return {
            key,
            title,
            description,
            ...resolved[name],
            saved: shownLevels({
                project: project ? config.projects[project]?.engine?.[name] : undefined,
                global: config.global.engine[name],
            }),
            fallback: ENGINE_RUN_DEFAULTS[name],
            choices: choiceRows(choices),
        };
    });
    return { ...(project ? { project } : {}), settings };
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
