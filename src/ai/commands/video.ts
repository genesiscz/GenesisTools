import { constants, copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaAsk } from "@genesiscz/utils/ai/catalog/media/types";
import { admitNow } from "@genesiscz/utils/ai/media/gate";
import { finishOrder, wishFor } from "@genesiscz/utils/ai/media/make";
import { fingerprintOf, type MediaOrder, usdText } from "@genesiscz/utils/ai/media/order";
import { giveYes, stopOrder } from "@genesiscz/utils/ai/media/person";
import { fileRefOf, placeOrder } from "@genesiscz/utils/ai/media/store";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { createQuietSpinner } from "@genesiscz/utils/cli/quiet-spinner";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";

interface VideoFlags {
    model?: string;
    account?: string;
    seconds?: string;
    size?: string;
    aspect: string;
    first?: string;
    last?: string;
    reference?: string[];
    sound?: boolean;
    take?: string;
    to?: string;
    json?: boolean;
}

function fail(text: string): void {
    out.log.error(text);
    process.exitCode = 1;
}

function numberOf(value: string | undefined, flag: string): number | undefined {
    const number = value === undefined ? undefined : Number(value);

    if (number !== undefined && !(number > 0)) {
        throw new Error(`${flag} takes a number above 0, not "${value}"`);
    }

    return number;
}

const reference = (path: string | undefined) => (path === undefined ? undefined : fileRefOf(resolve(path)));

function askOf(prompt: string, flags: VideoFlags): MediaAsk {
    return {
        kind: "video",
        prompt,
        seconds: numberOf(flags.seconds, "--seconds"),
        size: flags.size,
        aspect: flags.aspect,
        sound: flags.sound,
        firstFrame: reference(flags.first),
        lastFrame: reference(flags.last),
        ...(flags.reference ? { references: flags.reference.map((path) => fileRefOf(resolve(path))) } : {}),
    };
}

function priceOf({ costs, quote }: MediaOrder): string {
    if (costs === "quota") {
        return quote.credits === null ? "uses up the subscription" : `${quote.credits} credits of the subscription`;
    }

    return `at most ${usdText(quote.maxUsd ?? 0)}`;
}

/** Whether the order may go on: it runs already, or its yes and the limit are there, or a person says yes now. */
async function agreed(order: MediaOrder): Promise<boolean> {
    if (order.state !== "queued") {
        return true;
    }

    const answer = admitNow(order);

    if (answer.ok) {
        return true;
    }

    if (answer.code !== "yes") {
        const how = answer.code === "limit" ? ` A person raises it with: ${toolCommand("ai media limit <usd>")}` : "";
        fail(`${answer.text}${how} Nothing was sent. The order is ${order.id}.`);
        return false;
    }

    if (refuseWithoutPerson(`A video that costs (${priceOf(order)})`)) {
        return false;
    }

    const message = `Order this from ${order.provider}/${order.model}, ${priceOf(order)}?`;

    if (!(await p.confirm({ message, initialValue: false }))) {
        out.println("Nothing was sent.");
        return false;
    }

    await giveYes([order], fingerprintOf([order]));
    return true;
}

async function makeVideo(prompt: string, flags: VideoFlags): Promise<void> {
    const [provider, ...rest] = (flags.model ?? "").split("/");
    const model = rest.join("/");

    if (!provider || !model || !flags.account) {
        const models = mediaOffers().flatMap((row) => (row.kind === "video" ? [`${row.provider}/${row.model}`] : []));
        fail(
            `Name the model and the account that pays: --model <provider/model> --account <id>. Models: ${models.join(", ")}`
        );
        return;
    }

    const take = numberOf(flags.take, "--take");
    const ask = askOf(prompt, flags);
    const wish = await wishFor({ scope: "ai/video", account: flags.account, provider, model, ask, take });
    const { order } = await placeOrder(wish);

    if (!(await agreed(order))) {
        return;
    }

    // Animation frames on a redirected stream are only noise.
    const quiet = flags.json || order.state === "ready" || isQuietOutput();
    const spinner = quiet ? createQuietSpinner() : p.spinner();
    spinner.start(`Order ${order.id} at ${provider}`);
    const done = await withInterrupt(
        async (signal) => {
            const left = await finishOrder(order.id, {
                app: "ai-video",
                signal,
                changed: ({ state, why }) => spinner.message(why ? `${state}: ${why.text}` : state),
            });
            // Ctrl-C is a person's stop: what was not sent yet is not sent later by another process.
            return signal.aborted ? stopOrder(left.id) : left;
        },
        { handleTermination: true }
    );
    spinner.stop(`Order ${done.id} is ${done.state}`);
    const file = done.file?.path;
    const target = flags.to && file ? resolve(flags.to) : undefined;

    if (target && file) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(file, target, constants.COPYFILE_FICLONE);
    }

    if (done.state !== "ready") {
        const open = !done.stoppedAt && ["queued", "sending", "running"].includes(done.state);
        const next = open ? ` It goes on with: ${toolCommand(`ai media resume ${done.id}`)}` : "";
        fail(`${done.why?.text ?? `The order is ${done.state}.`}${next}`);
    }

    if (flags.json) {
        out.result(SafeJSON.stringify({ order: done, file: target ?? file ?? null }, null, 2));
    } else if (file) {
        out.result(target ?? file);
    }
}

export function registerVideoCommand(program: Command): void {
    program
        .command("video <prompt>")
        .description("Order one video from a model that costs; it is paid once, and an order that is there is taken")
        .option("--model <provider/model>", `The model, see: ${toolCommand("ai media offers")} --kind video`)
        .option("--account <id>", "The account that pays, by id or name")
        .option("--seconds <n>", "How long it is")
        .option("--size <size>", "480p, 720p, 1080p: what the model has")
        .option("--aspect <ratio>", "The shape of the picture", "9:16")
        .option("--first <picture>", "The picture that it starts with")
        .option("--last <picture>", "The picture that it ends with")
        .option("--reference <picture...>", "Pictures of the figures and the look")
        .option("--sound", "Ask for sound")
        .option("--no-sound", "Ask for none, which some models make cheaper")
        .option("--take <n>", "Another version of the same ask, which is paid again")
        .option("--to <file>", "Copy the result here")
        .option("--json", "Print the order as JSON")
        .action(async (prompt: string, flags: VideoFlags) => {
            try {
                await makeVideo(prompt, flags);
            } catch (error) {
                fail(error instanceof Error ? error.message : String(error));
            }
        });
}
