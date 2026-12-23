import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    ENGINE_AFTER_ANSWERS,
    ENGINE_AFTER_FINISH,
    ENGINE_AFTER_RECORDING,
    ENGINE_ON_BATTERY,
    ENGINE_OTHER_MEETINGS,
    type MeetingsConfig,
    type MeetingsConfigStore,
    type VoiceUnknownAsks,
    type VoiceWitnessUse,
} from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { applyConfigEdits } from "../config-edit";
import {
    resolveUnknownVoices,
    resolveVoiceWitnesses,
    VOICE_UNKNOWN_DEFAULT,
    VOICE_WITNESSES_DEFAULT,
} from "../engine/learning/guess-sources";
import {
    OWN_WORDS_AFTER_RECORDING_DEFAULT,
    type OwnWordsAfterRecording,
    resolveOwnWordsAfterRecording,
} from "../own-recording/setting";
import {
    choiceRows,
    chooseSetting,
    type Resolved,
    refuseUnknownProject,
    type SavedLevels,
    type SettingWords,
    shownLevels,
} from "../settings/levels";
import type { EngineJobTrigger } from "./job";
import {
    ENGINE_SETTING_KEYS,
    type EngineSettingKey,
    type EngineSettingRow,
    type EngineSettingsReport,
} from "./settings-schema";

const { log } = logger.scoped("meetings-engine-jobs");

type AfterRecording = (typeof ENGINE_AFTER_RECORDING)[number];
type AfterAnswers = (typeof ENGINE_AFTER_ANSWERS)[number];
type OtherMeetings = (typeof ENGINE_OTHER_MEETINGS)[number];
type OnBattery = (typeof ENGINE_ON_BATTERY)[number];
type AfterFinish = (typeof ENGINE_AFTER_FINISH)[number];

export interface ResolvedEngineRun {
    readonly afterRecording: Resolved<AfterRecording>;
    readonly afterAnswers: Resolved<AfterAnswers>;
    readonly otherMeetings: Resolved<OtherMeetings>;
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
    otherMeetings: "guess",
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
        otherMeetings: chooseSetting(
            "engine.otherMeetings",
            { project: project?.otherMeetings, global: global.otherMeetings },
            { values: ENGINE_OTHER_MEETINGS, fallback: ENGINE_RUN_DEFAULTS.otherMeetings, whenUnknown: "off" }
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

/** One setting of the report: its words, and where its value is saved, read and resolved. */
interface EngineSetting extends SettingWords {
    /** What a person may type in place of the whole key. */
    readonly name: string;
    readonly choices: Readonly<Record<string, SettingWords>>;
    readonly fallback: string;
    /** Where a level saves it; undefined for a project when every meeting has the same value. */
    path(project: string | undefined): readonly string[] | undefined;
    saved(config: MeetingsConfig, project: string | undefined): SavedLevels;
    resolve(config: MeetingsConfig, project: string | undefined): Resolved<string>;
}

/** A key of `global.engine` that a project can override. */
function engineSetting<N extends keyof ResolvedEngineRun>(
    name: N,
    words: SettingWords & { choices: Record<ResolvedEngineRun[N]["value"], SettingWords> }
): EngineSetting {
    return {
        ...words,
        name,
        fallback: ENGINE_RUN_DEFAULTS[name],
        path: (project) => [...(project ? ["projects", project] : ["global"]), "engine", name],
        saved: (config, project) => ({
            project: project ? config.projects[project]?.engine?.[name] : undefined,
            global: config.global.engine[name],
        }),
        resolve: (config, project) => resolveEngineRun({ record: { project }, config })[name],
    };
}

/** The setting that allows an automatic run, and what the run comes after, for a sentence. */
export function ownRunSetting(trigger: EngineJobTrigger): {
    name: "afterRecording" | "afterAnswers" | "otherMeetings";
    what: string;
} {
    if (trigger === "answers") {
        return { name: "afterAnswers", what: "your answers" };
    }

    return trigger === "voices"
        ? { name: "otherMeetings", what: "a changed voice" }
        : { name: "afterRecording", what: "a recording" };
}

/** Whether a meeting of any project would run again for a better voice. When none would, nobody has to look. */
export function otherMeetingsRun(config: EngineConfig): boolean {
    return [undefined, ...Object.keys(config.projects)].some(
        (project) => resolveEngineRun({ record: { project }, config }).otherMeetings.value === "guess"
    );
}

/** What each choice means to a person; every door shows these words, and Swift holds none of them. */
const SETTINGS: Record<EngineSettingKey, EngineSetting> = {
    "engine.afterRecording": engineSetting("afterRecording", {
        title: "After a recording",
        description: "What the engine does by itself when a recording ends.",
        choices: {
            guess: {
                title: "Make guesses",
                description: "It writes suggestions for speakers and misheard terms. It applies none of them.",
            },
            off: { title: "Do nothing", description: "The engine works on a meeting only when you ask for it." },
        },
    }),
    "sources.recorder.words.afterRecording": {
        name: "ownWords",
        title: "A meeting that no other app wrote down",
        description: "What happens when only your own recording has the meeting.",
        choices: {
            "when-missing": {
                title: "Write it down from my own recording",
                description:
                    "It waits 30 minutes for another app first. The model runs on this Mac: it is free, and no sound leaves the Mac.",
            },
            off: {
                title: "Do nothing",
                description: "The recording has no words and no guesses until you ask for them.",
            },
        } satisfies Record<OwnWordsAfterRecording, SettingWords>,
        fallback: OWN_WORDS_AFTER_RECORDING_DEFAULT,
        path: (project) => (project ? undefined : ["sources", "recorder", "words", "afterRecording"]),
        saved: (config) => ({ global: config.sources.recorder.words?.afterRecording }),
        resolve: resolveOwnWordsAfterRecording,
    },
    "engine.afterAnswers": engineSetting("afterAnswers", {
        title: "After your answers",
        description: "What the engine does by itself after you say who speaks.",
        choices: {
            guess: {
                title: "Guess the other lines again",
                description:
                    "It starts a minute after your last answer, or when the round ends. It uses the voices it already heard and asks no model.",
            },
            off: { title: "Do nothing", description: "The other lines keep their guess until you ask for a run." },
        },
    }),
    "engine.otherMeetings": engineSetting("otherMeetings", {
        title: "In other meetings",
        description: "What the engine does by itself in other meetings when a voice sample of a person changes.",
        choices: {
            guess: {
                title: "Guess again where a name would change",
                description:
                    "It starts ten minutes after your last answer or voice correction. It looks only at meetings whose voices are saved, and asks no model.",
            },
            off: { title: "Do nothing", description: "Other meetings keep their guesses until you ask for a run." },
        },
    }),
    "engine.onBattery": engineSetting("onBattery", {
        title: "On battery",
        description: "Whether that work waits for the power adapter. Work you start yourself never waits.",
        choices: {
            wait: { title: "Wait for power", description: "The work starts when the Mac is on the power adapter." },
            run: { title: "Work on battery too", description: "The work starts at once and uses the battery." },
        },
    }),
    "engine.afterFinish": engineSetting("afterFinish", {
        title: "After an automatic finish",
        description: "What happens by itself when a meeting is finished in automatic mode.",
        choices: {
            off: { title: "Do nothing", description: "A summary is made only when you ask for it." },
            summary: {
                title: "Make a summary",
                description:
                    "It sends the transcript to the model your model settings allow, and saves decisions, asks and open questions.",
            },
        },
    }),
    "meetings.voices.witnesses": {
        name: "witnesses",
        title: "Names from the facts of a meeting",
        description:
            "Who the call marks as the speaker, who was muted or away, and who sat at your microphone say who a voice is.",
        choices: {
            teach: {
                title: "Name voices, and remember them",
                description:
                    "Such a voice also helps to guess in later meetings. It is never saved as a voice sample, and your answer replaces it.",
            },
            name: {
                title: "Name voices in the same meeting",
                description: "Other meetings learn a voice only from your answers.",
            },
            off: {
                title: "Do not use them",
                description: "Names come from saved voices, the words and your answers.",
            },
        } satisfies Record<VoiceWitnessUse, SettingWords>,
        fallback: VOICE_WITNESSES_DEFAULT,
        path: (project) => (project ? undefined : ["meetings", "voices", "witnesses"]),
        saved: (config) => ({ global: config.meetings.voices.witnesses }),
        resolve: resolveVoiceWitnesses,
    },
    "meetings.voices.unknown": {
        name: "unknown",
        title: "An unknown voice in several meetings",
        description: "How often you are asked who a person is when nobody knows the voice yet.",
        choices: {
            once: {
                title: "Ask once",
                description:
                    "One meeting asks and says in how many meetings the voice speaks. Your answer gives the other meetings a guess.",
            },
            each: { title: "Ask in each meeting", description: "Every meeting asks for itself." },
        } satisfies Record<VoiceUnknownAsks, SettingWords>,
        fallback: VOICE_UNKNOWN_DEFAULT,
        path: (project) => (project ? undefined : ["meetings", "voices", "unknown"]),
        saved: (config) => ({ global: config.meetings.voices.unknown }),
        resolve: resolveUnknownVoices,
    },
};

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
    const settings = ENGINE_SETTING_KEYS.flatMap((key): EngineSettingRow[] => {
        const setting = SETTINGS[key];

        // A project's own page offers only what a project can save; a meeting shows everything that runs for it.
        if (options.project !== undefined && !setting.path(project)) {
            return [];
        }

        return [
            {
                key,
                title: setting.title,
                description: setting.description,
                ...setting.resolve(config, project),
                saved: shownLevels(setting.saved(config, project)),
                fallback: setting.fallback,
                choices: choiceRows(setting.choices),
            },
        ];
    });
    return { ...(project ? { project } : {}), settings };
}

/** A key as a person types it: whole (`engine.onBattery`) or its short name (`onBattery`). */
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
    const { choices, path: pathOf } = SETTINGS[key];
    const known = Object.keys(choices).join(", ");

    if (Boolean(value) === Boolean(clear)) {
        throw new Error(`Give a value (${known}) or clear the setting, one of the two.`);
    }

    if (value && !Object.hasOwn(choices, value)) {
        throw new Error(`Unknown value "${value}" for ${key}. The values: ${known}.`);
    }

    refuseUnknownProject(await config.read(), project);
    const keys = pathOf(project);

    if (!keys) {
        throw new Error(`${key} is one value for every meeting. Save it without a project.`);
    }

    const path = SafeJSON.stringify(keys, { strict: true });
    await applyConfigEdits(config, [value ? { path, value } : { path, unset: true }]);
    log.debug({ key, project, value }, "saved an engine setting");
    return engineSettings({ config, ...(project ? { project } : {}) });
}
