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
    type MeetingsConfig,
    type MeetingsConfigStore,
    MODEL_LOGS,
    MODEL_RUNS,
    type ModelLog,
    type ModelRuns,
    WORDS_WITNESSES,
    type WordsWitnessName,
} from "@genesiscz/utils/meetings/config";
import { applyConfigEdits } from "../config-edit";

const { log } = logger.scoped("meetings-models");

export type SettingSource = "project" | "global" | "default";

/** A setting's value with where it came from. `unknown` is a saved value this version does not know. */
export interface Resolved<T> {
    readonly value: T;
    readonly from: SettingSource;
    readonly unknown?: string;
}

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
    } satisfies Record<WordsWitnessName, ChoiceWords>,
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
    } satisfies Record<ModelAccess, ChoiceWords>,
    "models.runs": {
        here: { title: "On this Mac", description: "The call goes from this Mac to the provider, on your account." },
        server: {
            title: "On a server",
            description:
                "A server gets only the text of the task and answers with voice ids and names. None exists yet.",
        },
    } satisfies Record<ModelRuns, ChoiceWords>,
    "models.log": {
        full: {
            title: "Everything",
            description: "Each call keeps its whole question and answer in the meeting's folder, for you only.",
        },
        off: {
            title: "Facts only",
            description: "Each call keeps when, which account, tokens and result, but no text.",
        },
    } satisfies Record<ModelLog, ChoiceWords>,
};

interface ChoiceWords {
    readonly title: string;
    readonly description: string;
}

interface SettingWords extends ChoiceWords {
    readonly key: string;
    /** What runs when neither the project nor the global level saves one; absent: the account decides. */
    readonly fallback?: string;
}

/** Every setting of the two groups, in the order a settings page shows them. */
const SETTINGS = [
    {
        key: "words.witness",
        title: "Names from the words",
        description: "What reads the transcript to name voices, beside the sound.",
        fallback: "rules",
    },
    {
        key: "models.access",
        title: "Accounts a model may use",
        description: "Which of your AI accounts meetings may spend.",
        fallback: DEFAULT_MODEL_ACCESS,
    },
    {
        key: "models.account",
        title: "Account",
        description: "Automatic takes the subscription with the most room left.",
        fallback: "auto",
    },
    {
        key: "models.name",
        title: "Model",
        description: "A model id, such as claude-sonnet-5-6. Unset, the account's default model answers.",
    },
    {
        key: "models.runs",
        title: "Where the model call runs",
        description: "On this Mac with your account, or on a server.",
        fallback: "here",
    },
    {
        key: "models.log",
        title: "Log of model calls",
        description: "What the file of each call keeps. The file goes away with the meeting.",
        fallback: "full",
    },
] as const satisfies readonly SettingWords[];

export type ModelSettingKey = (typeof SETTINGS)[number]["key"];
export const MODEL_SETTING_KEYS = SETTINGS.map((setting) => setting.key) as [ModelSettingKey, ...ModelSettingKey[]];

function savedAt(level: ConfigGroups["global"] | ConfigGroups["projects"][string] | undefined, key: ModelSettingKey) {
    switch (key) {
        case "words.witness":
            return level?.words?.witness;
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

function savedValue({ config, project }: ResolveInput, key: ModelSettingKey): Resolved<string | undefined> {
    const own = project ? savedAt(config.projects[project], key) : undefined;

    if (own !== undefined) {
        return { value: own, from: "project" };
    }

    const shared = savedAt(config.global, key);
    return shared === undefined ? { value: undefined, from: "default" } : { value: shared, from: "global" };
}

/**
 * One closed choice: the project's value, else the global one, else the default. A value this version does not know
 * runs as `whenUnknown`, which is the careful side of the choice, and is reported.
 */
function choice<T extends string>(
    saved: Resolved<string | undefined>,
    options: { values: readonly T[]; fallback: T; whenUnknown: T }
): Resolved<T> {
    if (saved.value === undefined) {
        return { value: options.fallback, from: "default" };
    }

    const known = options.values.find((value) => value === saved.value);

    if (known !== undefined) {
        return { value: known, from: saved.from };
    }

    log.warn({ saved, whenUnknown: options.whenUnknown }, "a saved meetings model setting is unknown to this version");
    return { value: options.whenUnknown, from: saved.from, unknown: saved.value };
}

/** Which witness names voices from the words, for one project or for a meeting without one. */
export function resolveWords(input: ResolveInput): ResolvedWords {
    return {
        witness: choice(savedValue(input, "words.witness"), {
            values: WORDS_WITNESSES,
            fallback: "rules",
            whenUnknown: "rules",
        }),
        ...(input.project ? { project: input.project } : {}),
    };
}

/** How a model may be asked, for one project or for a meeting without one. Each key resolves alone. */
export function resolveModels(input: ResolveInput): ResolvedModels {
    const account = savedValue(input, "models.account");
    return {
        access: choice(savedValue(input, "models.access"), {
            values: MODEL_ACCESS,
            fallback: DEFAULT_MODEL_ACCESS,
            whenUnknown: "off",
        }),
        account: { value: account.value ?? "auto", from: account.from },
        name: savedValue(input, "models.name"),
        runs: choice(savedValue(input, "models.runs"), { values: MODEL_RUNS, fallback: "here", whenUnknown: "server" }),
        log: choice(savedValue(input, "models.log"), { values: MODEL_LOGS, fallback: "full", whenUnknown: "full" }),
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

export interface ModelSettingChoice extends ChoiceWords {
    readonly id: string;
}

export interface ModelSettingRow extends ChoiceWords {
    readonly key: ModelSettingKey;
    /** What runs now; absent for a model nobody named. */
    readonly value?: string;
    readonly from: SettingSource;
    readonly unknown?: string;
    /** What each level saves; absent when nothing is. */
    readonly saved: { readonly project?: string; readonly global?: string };
    readonly fallback?: string;
    /** The values to pick from; absent for free text. */
    readonly choices?: readonly ModelSettingChoice[];
}

export interface ModelSettingsReport {
    readonly project?: string;
    readonly settings: readonly ModelSettingRow[];
}

function refuseUnknownProject(config: ConfigGroups, project: string | undefined): void {
    if (project !== undefined && !config.projects[project]) {
        throw new Error(`No project ${project}. The known ones: ${Object.keys(config.projects).join(", ") || "none"}`);
    }
}

/** Names, providers and billing only: no credential is read for a list. */
async function accountChoices(): Promise<ModelSettingChoice[]> {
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

async function choicesOf(key: ModelSettingKey): Promise<ModelSettingChoice[] | undefined> {
    if (key === "models.name") {
        return undefined;
    }

    if (key === "models.account") {
        return accountChoices();
    }

    return Object.entries<ChoiceWords>(CHOICE_WORDS[key]).map(([id, words]) => ({ id, ...words }));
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
        "models.access": models.access,
        "models.account": models.account,
        "models.name": models.name,
        "models.runs": models.runs,
        "models.log": models.log,
    };
    const settings = await Promise.all(
        SETTINGS.map(async (setting: SettingWords & { key: ModelSettingKey }): Promise<ModelSettingRow> => {
            const { key } = setting;
            const own = project ? savedAt(config.projects[project], key) : undefined;
            const shared = savedAt(config.global, key);
            const choices = await choicesOf(key);
            return {
                ...setting,
                ...resolved[key],
                saved: { ...(own ? { project: own } : {}), ...(shared ? { global: shared } : {}) },
                ...(choices ? { choices } : {}),
            };
        })
    );
    return { ...(project ? { project } : {}), settings };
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
