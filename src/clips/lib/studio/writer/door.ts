import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { callLLMStructured } from "@genesiscz/utils/ai/core/call";
import { resolveAllowedTarget } from "@genesiscz/utils/ai/core/model-access";
import { logger } from "@genesiscz/utils/logger";
import { NoObjectGeneratedError } from "ai";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../../json-file";
import { clipsDir } from "../../paths";
import {
    atLowEffort,
    onlyAnthropic,
    refusalSentence,
    savedTitleAccount,
    TITLE_PROVIDER,
    titleAccount,
} from "../../titles-door";
import { refusedByVault } from "../../vault-refused";
import type { Maker } from "../types";

const { log } = logger.scoped("clips-studio-writer");

/** The owner's decision: Claude Sonnet at low effort, through a subscription account, and nothing else. */
export const WRITER_MODEL = MODEL_ROLES.anthropic.clipTitles;
const APP = "clips";
/** Thinking is counted in it too; a whole script with its drawing values is a few thousand tokens. */
const MAX_OUTPUT_TOKENS = 16_000;

/** What one call took, so that the answer can say what the work cost the subscription. */
export interface Call {
    step: string;
    seconds: number;
    inputTokens: number;
    outputTokens: number;
}

export interface Asked<S extends z.ZodType> {
    step: string;
    system: string;
    prompt: string;
    schema: S;
    signal?: AbortSignal;
}

export interface ModelDoor {
    model: string;
    account: string;
    ask<S extends z.ZodType>(asked: Asked<S>): Promise<{ object: z.output<S>; call: Call }>;
}

/** No subscription answered. The work is saved as far as it got and goes on with the same command later. */
export class NoModelAnswer extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(`${message} Nothing was lost: run the same command again later.`, options);
        this.name = "NoModelAnswer";
    }
}

/** The account's key is in the vault, and only the person at the Mac opens it. */
export class NeedsVaultYes extends NoModelAnswer {
    constructor(options?: ErrorOptions) {
        super("Needs your yes for the vault, open GenesisTools.", options);
        this.name = "NeedsVaultYes";
    }
}

/** A refusal of the vault window is remembered so long, so that nothing raises the window again by itself. */
const ASK_VAULT_AFTER_MS = 24 * 60 * 60_000;
const vaultMarkPath = () => clipsDir("studio-vault-wait.json");

export interface VaultGate {
    /** A person asked for the window again. */
    askAgain?: boolean;
    now?: () => number;
}

/** Runs what may open the vault window: at most once a day, unless a person asks for it again. */
export async function behindVault<T>(work: () => Promise<T>, { askAgain = false, now = Date.now }: VaultGate = {}) {
    const mark = readJsonFile(vaultMarkPath(), markSchema);

    if (!askAgain && mark?.refusedAt && now() - mark.refusedAt < ASK_VAULT_AFTER_MS) {
        throw new NeedsVaultYes();
    }

    try {
        const result = await work();

        if (mark?.refusedAt) {
            writeJsonFile(vaultMarkPath(), markSchema, { refusedAt: null });
        }

        return result;
    } catch (error) {
        if (!refusedByVault(error)) {
            throw error;
        }

        writeJsonFile(vaultMarkPath(), markSchema, { refusedAt: now() });
        throw new NeedsVaultYes({ cause: error });
    }
}

export interface Reply {
    object: unknown;
    usage?: { inputTokens?: number; outputTokens?: number };
}

/** One request to the model. A test has its own, which answers, cuts off and refuses as the real one does. */
export type Transport = (request: {
    system: string;
    prompt: string;
    schema: z.ZodType;
    signal?: AbortSignal;
}) => Promise<Reply>;

/** Counts each call, asks once more after an answer that does not fit, and names why nothing answered. */
export function doorOver({
    model,
    account,
    transport,
    vault,
}: {
    model: string;
    account: string;
    transport: Transport;
    vault?: VaultGate;
}): ModelDoor {
    return {
        model,
        account,
        async ask({ step, system, prompt, schema, signal }) {
            const started = performance.now();
            let [inputTokens, outputTokens] = [0, 0];

            for (let attempt = 1; ; attempt++) {
                try {
                    const reply = await behindVault(() => transport({ system, prompt, schema, signal }), vault);
                    inputTokens += reply.usage?.inputTokens ?? 0;
                    outputTokens += reply.usage?.outputTokens ?? 0;
                    const object = schema.parse(reply.object) as z.output<typeof schema>;
                    const call = { step, seconds: (performance.now() - started) / 1000, inputTokens, outputTokens };
                    log.debug(call, "model call");
                    return { object, call };
                } catch (error) {
                    signal?.throwIfAborted();

                    if (NoObjectGeneratedError.isInstance(error)) {
                        inputTokens += error.usage?.inputTokens ?? 0;
                        outputTokens += error.usage?.outputTokens ?? 0;

                        if (attempt < 2) {
                            log.warn(
                                { step, finish: error.finishReason },
                                "an answer that does not fit; asking once more"
                            );
                            continue;
                        }

                        throw new NoModelAnswer(
                            `The model gave no usable answer for the step "${step}" (${error.finishReason ?? "no reason given"}).`,
                            { cause: error }
                        );
                    }

                    if (error instanceof NoModelAnswer) {
                        throw error;
                    }

                    const sentence = refusalSentence(error);
                    log.warn({ error, step }, "model call failed");
                    throw sentence ? new NoModelAnswer(sentence, { cause: error }) : error;
                }
            }
        },
    };
}

export async function openModelDoor(maker: Maker | null = null, vault: VaultGate = {}): Promise<ModelDoor> {
    const store = await AiConfigStore.readOnly();

    if (maker && maker.provider !== TITLE_PROVIDER) {
        throw new NoModelAnswer(
            `The series names the provider ${maker.provider}. The writer and the judge use a Claude subscription only.`
        );
    }

    let target: Awaited<ReturnType<typeof resolveAllowedTarget>>;
    let name: string;

    try {
        const account = titleAccount(store, { flag: maker?.accountId ?? null, setting: await savedTitleAccount() });
        name = account.name;
        target = await behindVault(
            () =>
                resolveAllowedTarget({
                    access: "subscriptions",
                    app: APP,
                    account: account.id,
                    model: WRITER_MODEL,
                    store,
                }),
            vault
        );
    } catch (error) {
        if (error instanceof NoModelAnswer) {
            throw error;
        }

        throw new NoModelAnswer(`No Claude subscription account can be used: ${reasonOf(error)}`, { cause: error });
    }

    if (target.plugin.id !== TITLE_PROVIDER) {
        throw new NoModelAnswer(`The account resolves to ${target.plugin.id}, not to a Claude subscription.`);
    }

    const transport: Transport = async ({ system, prompt, schema, signal }) => {
        const binding = await target.plugin.bind({ account: target.account, fetch: onlyAnthropic(fetch) });

        try {
            const language = (modelId: string) => {
                const model = binding.language(modelId);

                if (typeof model === "string") {
                    throw new Error("The Claude binding gave no model");
                }

                return atLowEffort(model as Parameters<typeof atLowEffort>[0]);
            };
            return await callLLMStructured({
                model: { ...target, binding: { ...binding, language } },
                app: APP,
                systemPrompt: system,
                userPrompt: prompt,
                schema,
                maxTokens: MAX_OUTPUT_TOKENS,
                maxRetries: 0,
                abortSignal: signal,
            });
        } finally {
            binding.dispose?.();
        }
    };
    return doorOver({ model: target.model.id, account: name, transport, vault });
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function totalOf(calls: readonly Call[]) {
    const sum = (key: "seconds" | "inputTokens" | "outputTokens") => calls.reduce((all, call) => all + call[key], 0);
    return {
        calls: calls.length,
        seconds: Math.round(sum("seconds")),
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
    };
}

const markSchema = z.object({ refusedAt: z.number().nullable() });
