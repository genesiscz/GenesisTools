/** `tools ai gpu`: the models that run on a rented GPU. Only `wake` starts one. */

import { monthUsd, readDeployment } from "@genesiscz/utils/ai/gpu/deployments";
import { GPU_MODEL_IDS, GPU_MODELS, type GpuModelId, isGpuModelId } from "@genesiscz/utils/ai/gpu/models";
import { GpuNotReady, openGpu, sleepsByItself } from "@genesiscz/utils/ai/gpu/open";
import { DEFAULT_IDLE_SEC, removeGpu, setupGpu } from "@genesiscz/utils/ai/gpu/setup";
import { gpuState, gpuStateWords } from "@genesiscz/utils/ai/gpu/state";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";

function modelOf(value: string): GpuModelId | null {
    if (isGpuModelId(value)) {
        return value;
    }

    out.log.error(`No model "${value}" runs on a rented GPU. Models: ${GPU_MODEL_IDS.join(", ")}.`);
    process.exitCode = 1;
    return null;
}

function failed(error: unknown): void {
    out.log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}

function lines(): (share: number | null, words: string) => void {
    let last = "";
    return (_share, words) => {
        if (words !== last) {
            last = words;
            out.println(words);
        }
    };
}

function parseUsd(value: string): number {
    const usd = Number(value);

    if (!Number.isFinite(usd) || usd <= 0) {
        throw new Error(`--month-limit is a number of dollars above 0, not "${value}"`);
    }

    return usd;
}

export function registerGpuCommands(program: Command): void {
    const gpu = program.command("gpu").description("Models on a rented GPU: state, setup, wake, remove");

    gpu.command("state", { isDefault: true })
        .description("What runs and what it cost. It wakes nothing")
        .option("--json", "Print the state as JSON")
        .action(async (opts: { json?: boolean }) => {
            const states = await Promise.all(GPU_MODEL_IDS.map((model) => gpuState(model)));

            if (opts.json) {
                out.result(
                    SafeJSON.stringify(
                        states.map(({ company, ...state }) => ({ ...state, company: company?.id ?? null })),
                        null,
                        2
                    )
                );
                return;
            }

            for (const state of states) {
                out.println(gpuStateWords(state));
            }
        });

    gpu.command("setup <model>")
        .description("Put a model on a GPU of a company. Needs the account name and a limit for the month")
        .requiredOption("--account <name>", "Modal account; it is made when no account has this name")
        .requiredOption("--month-limit <usd>", "The most dollars this month", parseUsd)
        .option(
            "--idle <sec>",
            `Idle time until it sleeps (default: as set up before, else ${DEFAULT_IDLE_SEC})`,
            parsePositiveInt("--idle")
        )
        .action(async (name: string, opts: { account: string; monthLimit: number; idle?: number }) => {
            const model = modelOf(name);

            if (!model) {
                return;
            }

            try {
                const done = await withInterrupt((signal) =>
                    setupGpu({
                        model,
                        account: opts.account,
                        monthLimitUsd: opts.monthLimit,
                        idleSec: opts.idle,
                        signal,
                        progress: lines(),
                    })
                );
                out.println(
                    `${GPU_MODELS[model].title} is on ${done.company.title} and asleep. ${sleepsByItself(done.idleSec)}`
                );
                out.println(done.company.budget.words + ` ${done.company.budget.page}`);
            } catch (error) {
                failed(error);
            }
        });

    gpu.command("wake <model>")
        .description("Start the GPU and wait until it answers. This costs money")
        .action(async (name: string) => {
            const model = modelOf(name);

            if (!model) {
                return;
            }

            try {
                const before = readDeployment(model);
                const had = before ? monthUsd(before, new Date()) : 0;
                const began = Date.now();
                await withInterrupt((signal) =>
                    openGpu({ model, whenAsleep: "wake", signal, progress: lines(), app: "ai-gpu" })
                );
                const after = readDeployment(model);
                const cost = after ? Math.max(0, monthUsd(after, new Date()) - had) : 0;
                out.println(
                    `Awake after ${Math.round((Date.now() - began) / 1000)} s. About $${cost.toFixed(2)}. ${after ? sleepsByItself(after.idleSec) : ""}`
                );
            } catch (error) {
                failed(error instanceof GpuNotReady ? new Error(error.message) : error);
            }
        });

    gpu.command("remove <model>")
        .description("Remove everything at the company that has the name of this model")
        .option("--yes", "Do not ask")
        .action(async (name: string, opts: { yes?: boolean }) => {
            const model = modelOf(name);

            if (!model) {
                return;
            }

            if (!opts.yes) {
                if (!isInteractive()) {
                    out.log.error("Removing deletes the app and its weights at the company.");
                    out.log.info(suggestCommand("tools ai gpu", { add: ["remove", model, "--yes"] }));
                    process.exitCode = 1;
                    return;
                }

                const yes = await p.confirm({
                    message: `Remove the app and the weights of ${GPU_MODELS[model].title} at the company?`,
                    initialValue: false,
                });

                if (yes !== true) {
                    return;
                }
            }

            try {
                const company = await removeGpu(model);
                out.println(`Removed from ${company.title}. The account and its key stay.`);
            } catch (error) {
                failed(error);
            }
        });
}
