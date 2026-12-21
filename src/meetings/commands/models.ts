import { ui } from "@genesiscz/utils/cli/ui";
import { formatDateTime } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { listModelCalls, type ModelCallFacts, readModelCall } from "../lib/models/call-log";
import type { ModelSettingRow, ModelSettingsReport } from "../lib/models/report-schema";
import { MODEL_SETTING_KEYS } from "../lib/models/setting-keys";
import { modelSettings, parseModelSettingKey, setModelSetting, settingsProject } from "../lib/models/settings";
import { fail, unknownMeetingText } from "../lib/shared";

interface JsonOption {
    json?: boolean;
}

interface LevelOptions extends JsonOption {
    project?: string;
}

const KEY_WIDTH = 16;

function recordOf(store: MeetingStore, ref: string): MeetingRecord {
    const record = store.resolve(ref);

    if (!record) {
        throw new Error(unknownMeetingText(store, ref));
    }

    return record;
}

function origin(row: ModelSettingRow, project: string | undefined): string {
    const where = { project: `saved on project ${project}`, global: "saved for every project", default: "the default" };
    const unknown = row.unknown ? `; the saved "${row.unknown}" is unknown to this version` : "";
    return `${where[row.from]}${unknown}`;
}

function printSettings(report: ModelSettingsReport, opts: JsonOption): void {
    if (opts.json) {
        out.result(SafeJSON.stringify(report, null, 2));
        return;
    }

    for (const row of report.settings) {
        const picked = row.choices?.find((choice) => choice.id === row.value);
        ui.kv(row.key, `${row.value ?? "the account's default model"}, ${origin(row, report.project)}`, KEY_WIDTH);
        ui.dim(`  ${row.title}. ${picked?.description ?? row.description}`);
    }
}

async function show(meeting: string | undefined, opts: LevelOptions): Promise<void> {
    try {
        const record = meeting ? recordOf(new MeetingStore(), meeting) : undefined;
        const project = settingsProject({ ...(record ? { record } : {}), project: opts.project });
        printSettings(
            await modelSettings({ config: new MeetingsConfigStore(), ...(project ? { project } : {}) }),
            opts
        );
    } catch (err) {
        fail(err);
    }
}

async function set(key: string, value: string | undefined, opts: LevelOptions & { clear?: boolean }): Promise<void> {
    try {
        const report = await setModelSetting({
            config: new MeetingsConfigStore(),
            key: parseModelSettingKey(key),
            ...(value === undefined ? {} : { value }),
            ...(opts.clear ? { clear: true } : {}),
            ...(opts.project ? { project: opts.project } : {}),
        });
        printSettings(report, opts);
    } catch (err) {
        fail(err);
    }
}

function outcomeText({ outcome }: ModelCallFacts): string {
    switch (outcome.state) {
        case "started":
            return "started, and its process ended before an answer";
        case "ok":
            return `${outcome.named} named${outcome.dropped > 0 ? `, ${outcome.dropped} dropped` : ""}`;
        case "refused":
            return `${outcome.code}: ${outcome.text}`;
        default: {
            const never: never = outcome;
            return never;
        }
    }
}

/** A subscription call costs nothing more, so its list price says what it is. */
function costText(call: ModelCallFacts): string[] {
    if (call.costUsd === undefined) {
        return [];
    }

    const price = `$${call.costUsd.toFixed(4)}`;
    return [call.account?.billing === "subscription" ? `list price ${price}, paid by the subscription` : price];
}

function factsText(call: ModelCallFacts): string {
    const { tokens } = call;
    return [
        call.runs === "here" ? "this Mac" : "server",
        ...(call.account ? [`${call.account.provider} (${call.account.billing})`] : []),
        ...(call.model ? [call.model] : []),
        ...(tokens ? [`${tokens.input + tokens.cacheRead + tokens.cacheWrite} tokens in, ${tokens.output} out`] : []),
        ...(call.ms === undefined ? [] : [`${(call.ms / 1000).toFixed(1)} s`]),
        ...costText(call),
        ...(call.sent ? [] : ["nothing was sent"]),
    ].join(", ");
}

function calls(ref: string, opts: JsonOption): void {
    try {
        const store = new MeetingStore();
        const list = listModelCalls(store, recordOf(store, ref).id);

        if (opts.json) {
            out.result(SafeJSON.stringify(list, null, 2));
            return;
        }

        if (list.calls.length === 0) {
            ui.dim(`No model call in ${list.meeting}.`);
        }

        for (const call of list.calls) {
            out.println(`${call.id}  ${formatDateTime(call.at)}  ${outcomeText(call)}`);
            ui.dim(`  ${factsText(call)}`);
        }

        for (const file of list.unreadable) {
            ui.warn(`${file} does not read as a model call of this version.`);
        }
    } catch (err) {
        fail(err);
    }
}

function call(ref: string, id: string, opts: JsonOption): void {
    try {
        const store = new MeetingStore();
        const found = readModelCall(store, recordOf(store, ref).id, id);

        if (opts.json) {
            out.result(SafeJSON.stringify(found, null, 2));
            return;
        }

        ui.kv("call", found.id, KEY_WIDTH);
        ui.kv("when", formatDateTime(found.at), KEY_WIDTH);
        ui.kv("outcome", outcomeText(found), KEY_WIDTH);
        ui.kv("ran", factsText(found), KEY_WIDTH);
        ui.kv("account", found.account?.id ?? "none", KEY_WIDTH);

        if (found.job) {
            ui.kv("job", found.job, KEY_WIDTH);
        }

        if (!found.texts) {
            ui.dim("Its texts were not kept: models.log was off.");
            return;
        }

        out.println(`\n--- system\n${found.texts.system}\n\n--- prompt\n${found.texts.prompt}`);
        out.println(`\n--- answer\n${found.texts.answer ?? "(none)"}`);
    } catch (err) {
        fail(err);
    }
}

export function registerModelsCommand(program: Command): void {
    const models = program
        .command("models")
        .description("How meetings may ask a language model: which accounts, where it runs, and the log of every call");
    models
        .command("show", { isDefault: true })
        .argument("[meeting]", "a meeting, for the settings of its project")
        .description("Show each setting with its value and where it came from")
        .option("--project <name>", "the settings of a project")
        .option("--json", "print { project?, settings } as JSON, with the values to pick from")
        .action(show);
    models
        .command("set")
        .argument("<key>", `the setting: ${MODEL_SETTING_KEYS.join(", ")} (its last word is enough)`)
        .argument("[value]", "the new value")
        .description("Save a setting for every project, or for one with --project")
        .option("--project <name>", "save it on this project only")
        .option("--clear", "remove the saved value, so the next level applies")
        .option("--json", "print the settings after the change as JSON")
        .action(set);
    models
        .command("calls")
        .argument("<meeting>", "meeting id, a unique prefix or last")
        .description("List the model calls of a meeting, newest first")
        .option("--json", "print { meeting, calls, unreadable } as JSON")
        .action(calls);
    models
        .command("call")
        .argument("<meeting>", "meeting id, a unique prefix or last")
        .argument("<id>", "the call's id, a unique start of it, or last")
        .description("Print one model call: the whole question, the raw answer, tokens and outcome")
        .option("--json", "print the call as JSON")
        .action(call);
}
