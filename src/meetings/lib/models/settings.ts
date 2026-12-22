import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import {
    checkModelAccess,
    DEFAULT_MODEL_ACCESS,
    MODEL_ACCESS,
    type ModelAccess,
    ModelAccessError,
    resolveAllowedTarget,
} from "@genesiscz/utils/ai/core/model-access";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { aiConfigAccountListCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    CUT_LINES,
    type CutLines,
    type MeetingsConfig,
    type MeetingsConfigStore,
    MODEL_LOGS,
    MODEL_RUNS,
    type ModelLog,
    type ModelRuns,
    WORDS_WITNESSES,
    type WordsWitnessName,
} from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { applyConfigEdits } from "../config-edit";
import {
    choiceRows,
    chooseSetting,
    type Resolved,
    refuseUnknownProject,
    type SavedLevels,
    type SettingSource,
    type SettingWords,
    savedSetting,
    shownLevels,
} from "../settings/levels";
import type { ModelSettingRow, ModelSettingsReport } from "./report-schema";
import { MODEL_SETTING_KEYS, type ModelSettingKey } from "./setting-keys";

const { log } = logger.scoped("meetings-models");

export interface ResolvedWords {
    readonly witness: Resolved<WordsWitnessName>;
    readonly project?: string;
}

export interface ResolvedModels {
    readonly access: Resolved<ModelAccess>;
    /** `auto`, or an account id. */
    readonly account: Resolved<string>;
    /** Absent value: the account's own default model. */
    readonly name: Resolved<string | undefined>;
    readonly runs: Resolved<ModelRuns>;
    readonly log: Resolved<ModelLog>;
    readonly project?: string;
}

type ConfigGroups = Pick<MeetingsConfig, "global" | "projects">;
interface ResolveInput {
    readonly config: ConfigGroups;
    readonly project?: string;
}

/** What each choice means to a person; every door shows these words, and Swift holds none of them. */
const CHOICE_WORDS = {
    "words.witness": {
        off: { title: "Off", description: "Names come from the sound and your answers only." },
        rules: {
            title: "Rules",
            description: "Local rules read who is called by name and who answers. No model, nothing leaves this Mac.",
        },
        model: {
            title: "Rules, then a model",
            description: "The rules run first, and a model reads the transcript only for the voices they leave open.",
        },
    } satisfies Record<WordsWitnessName, SettingWords>,
    "words.cutLines": {
        on: {
            title: "Cut the line",
            description: "Each part shows its own guess. Reject the cut, and the next run gives the line one name.",
        },
        off: { title: "Keep one name", description: "The whole line keeps one name, also when two people share it." },
    } satisfies Record<CutLines, SettingWords>,
    "models.access": {
        off: { title: "Off", description: "No model call, on any account." },
        subscriptions: {
            title: "Subscriptions only",
            description: "Only accounts you pay a flat plan for. An API key is never used.",
        },
        all: {
            title: "Subscriptions and API accounts",
            description: "Also an API account, but only the one you name as the account. Each call can cost money.",
        },
    } satisfies Record<ModelAccess, SettingWords>,
    "models.runs": {
        here: { title: "On this Mac", description: "The call goes from this Mac to the provider, on your account." },
        server: {
            title: "On a server",
            description:
                "A server gets only the text of the task and answers with voice ids and names. None exists yet.",
        },
    } satisfies Record<ModelRuns, SettingWords>,
    "models.log": {
        full: {
            title: "Everything",
            description: "Each call keeps its whole question and answer in the meeting's folder, for you only.",
        },
        off: {
            title: "Facts only",
            description: "Each call keeps when, which account, tokens and result, but no text.",
        },
    } satisfies Record<ModelLog, SettingWords>,
};

interface ModelSettingWords extends SettingWords {
    /** What runs when neither the project nor the global level saves one; absent: the account decides. */
    readonly fallback?: string;
}

const SETTINGS: Record<ModelSettingKey, ModelSettingWords> = {
    "words.witness": {
        title: "Names from the words",
        description: "What reads the transcript to name voices, beside the sound.",
        fallback: "rules",
    },
    "words.cutLines": {
        title: "Lines of two people",
        description:
            "A line that a person in the room and a person on the call share. Unset, only the automatic mode cuts it.",
        fallback: "on",
    },
    "models.access": {
        title: "Accounts a model may use",
        description: "Which of your AI accounts meetings may spend.",
        fallback: DEFAULT_MODEL_ACCESS,
    },
    "models.account": {
        title: "Account",
        description: "Automatic takes the subscription with the most room left.",
        fallback: "auto",
    },
    "models.name": {
        title: "Model",
        description: "A model id, such as claude-sonnet-5-6. Unset, the account's default model answers.",
    },
    "models.runs": {
        title: "Where the model call runs",
        description: "On this Mac with your account, or on a server.",
        fallback: "here",
    },
    "models.log": {
        title: "Log of model calls",
        description: "What the file of each call keeps. The file goes away with the meeting.",
        fallback: "full",
    },
};

function savedAt(level: ConfigGroups["global"] | ConfigGroups["projects"][string] | undefined, key: ModelSettingKey) {
    switch (key) {
        case "words.witness":
            return level?.words?.witness;
        case "words.cutLines":
            return level?.words?.cutLines;
        case "models.access":
            return level?.models?.access;
        case "models.account":
            return level?.models?.account;
        case "models.name":
            return level?.models?.name;
        case "models.runs":
            return level?.models?.runs;
        case "models.log":
            return level?.models?.log;
        default: {
            const never: never = key;
            return never;
        }
    }
}

function levelsOf({ config, project }: ResolveInput, key: ModelSettingKey): SavedLevels {
    return {
        project: project ? savedAt(config.projects[project], key) : undefined,
        global: savedAt(config.global, key),
    };
}

/** Which witness names voices from the words, for one project or for a meeting without one. */
export function resolveWords(input: ResolveInput): ResolvedWords {
    return {
        witness: chooseSetting("words.witness", levelsOf(input, "words.witness"), {
            values: WORDS_WITNESSES,
            fallback: "rules",
            whenUnknown: "rules",
        }),
        ...(input.project ? { project: input.project } : {}),
    };
}

/** Whether lines are cut between the channels. Unset, only a mode that names whole voices cuts them. */
export function resolveCutLines(input: ResolveInput, wholeVoices: boolean): Resolved<CutLines> {
    return chooseSetting("words.cutLines", levelsOf(input, "words.cutLines"), {
        values: CUT_LINES,
        fallback: wholeVoices ? "on" : "off",
        whenUnknown: "off",
    });
}

/** How a model may be asked, for one project or for a meeting without one. Each key resolves alone. */
export function resolveModels(input: ResolveInput): ResolvedModels {
    const account = savedSetting(levelsOf(input, "models.account"));
    return {
        access: chooseSetting("models.access", levelsOf(input, "models.access"), {
            values: MODEL_ACCESS,
            fallback: DEFAULT_MODEL_ACCESS,
            whenUnknown: "off",
        }),
        account: { value: account.value ?? "auto", from: account.from },
        name: savedSetting(levelsOf(input, "models.name")),
        runs: chooseSetting("models.runs", levelsOf(input, "models.runs"), {
            values: MODEL_RUNS,
            fallback: "here",
            whenUnknown: "server",
        }),
        log: chooseSetting("models.log", levelsOf(input, "models.log"), {
            values: MODEL_LOGS,
            fallback: "full",
            whenUnknown: "full",
        }),
        ...(input.project ? { project: input.project } : {}),
    };
}

/** The command that changes a setting on the level that holds it now. */
export function changeCommand(
    key: ModelSettingKey,
    value: string,
    level: { from: SettingSource; project?: string }
): string {
    return toolCommand(
        "meetings models set",
        key,
        value,
        ...(level.from === "project" && level.project ? ["--project", level.project] : [])
    );
}

/** Names, providers and billing only: no credential is read for a list. */
async function accountChoices(): Promise<ModelSettingRow["choices"]> {
    const accounts = (await AiConfigStore.readOnly()).accounts({ enabled: true });
    return [
        {
            id: "auto",
            title: "Automatic",
            description: "The subscription with the most room left; never an API account.",
        },
        ...accounts.map((account) => ({
            id: account.id,
            title: account.name,
            description:
                account.billing.mode === "subscription"
                    ? `${account.provider}, a subscription.`
                    : `${account.provider}, not a subscription: needs access to API accounts.`,
        })),
    ];
}

async function choicesOf(key: ModelSettingKey): Promise<ModelSettingRow["choices"]> {
    if (key === "models.name") {
        return undefined;
    }

    if (key === "models.account") {
        return accountChoices();
    }

    return choiceRows(CHOICE_WORDS[key]);
}

/**
 * `meetings models show` for every door: each setting with its words, its value, where it came from, what each level
 * saves and the values to pick from. An unknown project is refused, so a typo never reads as "nothing saved".
 */
export async function modelSettings(options: {
    config: MeetingsConfigStore;
    project?: string;
}): Promise<ModelSettingsReport> {
    const config = await options.config.read();
    const { project } = options;
    refuseUnknownProject(config, project);
    const input = { config, ...(project ? { project } : {}) };
    const words = resolveWords(input);
    const models = resolveModels(input);
    const resolved: Record<ModelSettingKey, Resolved<string | undefined>> = {
        "words.witness": words.witness,
        "words.cutLines": resolveCutLines(input, true),
        "models.access": models.access,
        "models.account": models.account,
        "models.name": models.name,
        "models.runs": models.runs,
        "models.log": models.log,
    };
    const settings = await Promise.all(
        MODEL_SETTING_KEYS.map(async (key): Promise<ModelSettingRow> => {
            const choices = await choicesOf(key);
            return {
                key,
                ...SETTINGS[key],
                ...resolved[key],
                saved: shownLevels(levelsOf(input, key)),
                ...(choices ? { choices } : {}),
            };
        })
    );
    return { ...(project ? { project } : {}), settings };
}

/** The project whose settings a meeting runs with; naming both a meeting and a project is refused. */
export function settingsProject(options: {
    record?: Pick<MeetingRecord, "project">;
    project?: string;
}): string | undefined {
    if (options.record && options.project) {
        throw new Error("Name a meeting or a project, not both: a meeting runs its project's settings.");
    }

    return options.record ? options.record.project : options.project;
}

/** A key as a person types it: whole (`models.access`) or its last word (`access`). */
export function parseModelSettingKey(given: string): ModelSettingKey {
    const key = MODEL_SETTING_KEYS.find((known) => known === given || known.split(".")[1] === given);

    if (!key) {
        throw new Error(`Unknown setting "${given}". The settings: ${MODEL_SETTING_KEYS.join(", ")}.`);
    }

    return key;
}

/** The account's id for a name or an id, refused when the access of that level would refuse every call on it. */
async function accountIdOf(given: string, models: ResolvedModels): Promise<string> {
    if (given === "auto") {
        return given;
    }

    const account = (await AiConfigStore.readOnly()).account(given);

    if (!account) {
        throw new Error(`No AI account "${given}". List them: ${aiConfigAccountListCommand()}`);
    }

    try {
        const target = await resolveAllowedTarget({ access: "all", app: "meetings", account: account.id });
        checkModelAccess(target, models.access.value === "off" ? "subscriptions" : models.access.value);
    } catch (error) {
        if (error instanceof ModelAccessError && error.code === "not-subscription") {
            throw new Error(
                `${error.message} To allow API accounts, which can cost money: ${toolCommand("meetings models set", "models.access", "all", ...(models.project ? ["--project", models.project] : []))}`
            );
        }

        throw error;
    }

    return account.id;
}

/**
 * `meetings models set <key> [value]` for every door: saves one key on the global level or on a project, or removes it
 * (`clear`), so the next level applies. The value is checked against the choices this version knows.
 */
export async function setModelSetting(options: {
    config: MeetingsConfigStore;
    key: ModelSettingKey;
    value?: string;
    clear?: boolean;
    project?: string;
}): Promise<ModelSettingsReport> {
    const { config, key, project, clear } = options;
    const given = options.value?.trim();

    if (Boolean(given) === Boolean(clear)) {
        throw new Error("Give a value or --clear, one of the two.");
    }

    const current = await config.read();
    refuseUnknownProject(current, project);
    const path = SafeJSON.stringify([...(project ? ["projects", project] : ["global"]), ...key.split(".")]);

    if (!given) {
        await applyConfigEdits(config, [{ path, unset: true }]);
        return modelSettings(options);
    }

    let value = given;

    if (key === "models.account") {
        value = await accountIdOf(given, resolveModels({ config: current, ...(project ? { project } : {}) }));
    } else if (key !== "models.name" && !Object.hasOwn(CHOICE_WORDS[key], given)) {
        throw new Error(
            `Unknown value "${given}" for ${key}. The values: ${Object.keys(CHOICE_WORDS[key]).join(", ")}.`
        );
    }

    await applyConfigEdits(config, [{ path, value }]);
    log.debug({ key, project }, "saved a meetings model setting");
    return modelSettings(options);
}
