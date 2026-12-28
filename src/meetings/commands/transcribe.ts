import { getAllProviders } from "@genesiscz/utils/ai/providers/index";
import { isInteractive } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatDateTime } from "@genesiscz/utils/date";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";
import type { OwnWordsMade, OwnWordsPlan } from "../lib/own-recording/words-schema";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";

interface TranscribeOptions {
    provider?: string | boolean;
    model?: string;
    language?: string;
    dryRun?: boolean;
    yes?: boolean;
    json?: boolean;
}

const minutes = (sec: number) => (sec / 60).toFixed(1);

function priceText({ remote, usd }: OwnWordsPlan): string {
    if (!remote) {
        return "free, and the sound stays on this Mac";
    }

    const price = usd === null ? "its price is not known" : `about $${usd.toFixed(4)} at list price`;
    return `${price}, and the sound goes to its server`;
}

function planRows(plan: OwnWordsPlan): string[] {
    const { replaces } = plan;
    const sound = plan.speechMeasured
        ? `${minutes(plan.seconds)} minutes of speech`
        : `At most ${minutes(plan.seconds)} minutes of sound (where somebody speaks is measured first)`;
    const rows = [
        `Writes down our own recording of "${escapeTerminalControls(plan.title || plan.meeting)}".`,
        `${sound}, language ${plan.language}${plan.languageFromSound ? " unless the sound shows another one" : ""}, with ${plan.provider} ${plan.model}: ${priceText(plan)}.`,
        plan.use === "lines"
            ? "The words become the transcript of the meeting."
            : "Another source owns the lines, so the words are only kept for comparison.",
    ];

    if (replaces) {
        const open = replaces.suggestions > 0 ? ` The ${replaces.suggestions} open suggestions on them go too.` : "";
        rows.push(
            `Replaces our ${replaces.lines} lines of ${formatDateTime(replaces.madeAt)} (${replaces.model}).${open}`
        );
    }

    return rows;
}

function madeText({ use, lines, meeting }: OwnWordsMade): string {
    if (use === "nothing") {
        return "No transcript line came out of the recording. The meeting stays as it was.";
    }

    return use === "lines"
        ? `The meeting has ${lines} lines now. Read them: ${toolCommand("meetings", "transcript", meeting)}`
        : `${lines} lines are kept for comparison. The transcript did not change.`;
}

/** A run on a server costs money, so a person says yes to it. */
async function agreed(plan: OwnWordsPlan, opts: TranscribeOptions): Promise<boolean> {
    if (!plan.remote || opts.yes) {
        return true;
    }

    if (!isInteractive()) {
        fail(`Nothing was sent. To send the sound to ${plan.provider}, add --yes.`);
        return false;
    }

    const yes = await p.confirm({
        message: `Send the sound to ${plan.provider}?`,
        initialValue: false,
        cancel: "back",
    });

    if (p.isCancel(yes) || !yes) {
        ui.dim("Nothing was sent.");
        return false;
    }

    return true;
}

async function transcribe(ref: string, opts: TranscribeOptions): Promise<void> {
    try {
        const provider = await pickEnumFlag({
            tool: toolCommand("meetings"),
            subcommand: ["transcribe", ref],
            flag: "--provider",
            given: opts.provider,
            values: getAllProviders()
                .filter((one) => one.supports("transcribe"))
                .map((one) => one.type),
        });

        if (provider === null) {
            return;
        }

        const params = {
            meeting: ref,
            ...(provider ? { provider } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.language ? { language: opts.language } : {}),
        };
        await withMeetingsClient(async (client) => {
            const plan = await client.call("meeting.transcribe.preview", params);

            if (opts.dryRun && opts.json) {
                out.result(plan);
                return;
            }

            if (plan.refusal) {
                fail(plan.refusal);
                return;
            }

            for (const row of planRows(plan)) {
                ui.info(row);
            }

            if (opts.dryRun || !(await agreed(plan, opts))) {
                return;
            }

            let told = "";
            const made = await withInterrupt((signal) =>
                client.call(
                    "meeting.transcribe",
                    { ...params, meeting: plan.meeting },
                    {
                        signal,
                        onProgress: ({ label }) => {
                            if (label && label !== told) {
                                told = label;
                                ui.dim(label);
                            }
                        },
                    }
                )
            );

            if (opts.json) {
                out.result(made);
            } else {
                ui.ok(madeText(made));

                for (const note of made.notes ?? []) {
                    ui.warn(note);
                }
            }
        });
    } catch (error) {
        fail(error);
    }
}

export function registerTranscribeCommand(program: Command): void {
    program
        .command("transcribe")
        .argument("<meeting>", "a meeting id, a unique prefix, last, or wisprflow:<id>")
        .description("Write our own recorder's sound down: the transcript of a recording that no other source has")
        .option("--provider [provider]", "who writes it down; default: the local model, which is free")
        .option("--model <model>", "a model of that provider")
        .option(
            "--language <code>",
            "what is spoken (cs, en), or auto for each clip alone; default: the saved language, else the one that the recording sounds like"
        )
        .option("--dry-run", "print the model, the minutes and the price, and run nothing")
        .option("-y, --yes", "with a provider that costs money: send the sound without the question")
        .option("--json", "print { meeting, use, lines, model, readSec, notes? }, or the plan with --dry-run, as JSON")
        .action(transcribe);
}
