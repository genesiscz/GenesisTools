import { env } from "@genesiscz/utils/env";
import { formatBytes } from "@genesiscz/utils/format";
import { aiConfigCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { importStorePackage, isStorePackageInstalled } from "@genesiscz/utils/package-store";
import { ensureHuggingFaceTransformers } from "../../../ensure-hf";
import type { LoadedWhisper } from "../../../LanguageDetector";
import { suppressConsoleWarnings } from "../../../suppress-warnings";
import type { HfDownloadProgress, OnProgress } from "../../../types";
import { resolveDevice, resolveSpeechDevice } from "../../device";
import { loadLimit, restBetweenPieces } from "../../load-limit";
import { getWhisperDtype, isFp16Incompatible, markFp16Incompatible } from "./dtype";

export { getWhisperDtype, isFp16Incompatible, markFp16Incompatible } from "./dtype";

export type PipelineInstance = {
    (input: unknown, options?: Record<string, unknown>): Promise<unknown>;
    dispose(): Promise<void>;
    tokenizer: unknown;
    /** Of a speech pipeline: what `whisperLanguageShares` reads. */
    model?: LoadedWhisper["model"];
    processor?: LoadedWhisper["processor"];
};

/** The `pipeline()` call itself, injectable so the failure paths are testable without ONNX. */
export type PipelineLoader = (
    task: string,
    model: string,
    options: Record<string, unknown>
) => Promise<PipelineInstance>;

export interface TransformersJsRuntimeOptions {
    /** Require the installed package and cached model files; never install, resolve credentials or delete cache files. */
    localFilesOnly?: boolean;
    loader?: PipelineLoader;
    /** Skips the `ensurePackage` prompt; tests supply their own loader. */
    ensureInstalled?: () => Promise<boolean>;
    resolveDeviceFn?: (task: string) => Promise<string>;
    promptForToken?: (model: string) => Promise<string | null>;
}

const SPEECH_TASK = "automatic-speech-recognition";

/**
 * ONNX Runtime's threads wait for the next piece of work in a busy loop. That was 60 % of the CPU time of a speech
 * model, and it made nothing faster: without the loop half a minute of speech takes 17 s of CPU time instead of 34 s,
 * in the same time on the clock, with the same text.
 */
const SLEEPING_THREADS = { "session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0" } as const;

/**
 * The device of a pipeline. On a Mac only speech runs on the GPU. The other models stay on the CPU: they are small, and
 * the vectors of an index must stay comparable with those that it has. transformers.js takes "coreml" on a Mac too, but
 * leaves the work to the CPU.
 */
export async function resolvePipelineDevice(task: string): Promise<string> {
    const speech = task === SPEECH_TASK ? await resolveSpeechDevice() : undefined;

    if (speech) {
        return speech;
    }

    const { device } = await resolveDevice();
    return device === "coreml" ? "cpu" : device;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the runtime says when an operation failed, and not the caller's own callback. */
const RUN_FAILURE = /webgpu|OrtRun|Non-zero status code/i;

/** The pipelines on the GPU. One that is still open when the process ends stops it with a crash (exit 134). */
const openOnGpu = new Set<PipelineInstance>();

function closeAtExit(): void {
    for (const pipe of openOnGpu) {
        // The native release happens in the call itself, so it is over before the process ends.
        void pipe.dispose();
    }
}

/**
 * A pipeline on the GPU with the CPU behind it: the GPU can also fail in the middle, for example when the Mac loses it.
 * The same call then runs on the CPU, and so does every later one.
 */
function withCpuBehind(gpu: PipelineInstance, onCpu: (error: unknown) => Promise<PipelineInstance>): PipelineInstance {
    let cpu: Promise<PipelineInstance> | undefined;
    const run = async <T>(work: (pipe: PipelineInstance) => Promise<T>): Promise<T> => {
        if (!cpu) {
            try {
                return await work(gpu);
            } catch (error) {
                if (!RUN_FAILURE.test(messageOf(error))) {
                    throw error;
                }

                cpu ??= onCpu(error);
            }
        }

        return work(await cpu);
    };

    if (openOnGpu.size === 0 && !process.listeners("exit").includes(closeAtExit)) {
        process.once("exit", closeAtExit);
    }

    const { model, processor, tokenizer } = gpu;
    const ask = (input: unknown, options?: Record<string, unknown>) => run((pipe) => pipe(input, options));
    const pipe: PipelineInstance = Object.assign(ask, {
        tokenizer,
        ...(processor ? { processor } : {}),
        // One step of the model itself names the language of a sound.
        ...(model
            ? {
                  model: Object.assign(
                      (inputs: Record<string, unknown>) => run((pipe) => (pipe.model ?? model)(inputs)),
                      {
                          generation_config: model.generation_config,
                      }
                  ),
              }
            : {}),
        dispose: async () => {
            openOnGpu.delete(pipe);
            await Promise.all([gpu.dispose(), cpu?.then((other) => other.dispose())]);
        },
    });
    openOnGpu.add(pipe);
    return pipe;
}

async function defaultLoader(task: string, model: string, options: Record<string, unknown>): Promise<PipelineInstance> {
    const { pipeline } =
        await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");

    return (await pipeline(task as Parameters<typeof pipeline>[0], model, options)) as unknown as PipelineInstance;
}

/**
 * Owns every transformers.js pipeline in the process: one cache keyed by
 * `task:model`, one in-flight promise per key so concurrent callers share a
 * load, and the two error-recovery paths (gated model → token prompt,
 * fp16 ONNX crash → lowered graph optimization).
 */
export class TransformersJsRuntime {
    readonly id = "transformers-js" as const;

    private pipelines = new Map<string, PipelineInstance>();
    private pendingPipelines = new Map<string, Promise<PipelineInstance>>();
    private readonly localFilesOnly: boolean;
    private readonly loader: PipelineLoader;
    private readonly ensureInstalled: () => Promise<boolean>;
    private readonly resolveDeviceFn: (task: string) => Promise<string>;
    private readonly promptForToken: (model: string) => Promise<string | null>;

    constructor(options: TransformersJsRuntimeOptions = {}) {
        this.localFilesOnly = options.localFilesOnly ?? false;
        this.loader = options.loader ?? defaultLoader;
        this.ensureInstalled = options.ensureInstalled ?? ensureHuggingFaceTransformers;
        this.resolveDeviceFn = options.resolveDeviceFn ?? resolvePipelineDevice;
        this.promptForToken = options.promptForToken ?? promptForHfToken;
    }

    async getPipeline(task: string, model: string, onProgress?: OnProgress): Promise<PipelineInstance> {
        const key = `${task}:${model}`;
        const existing = this.pipelines.get(key);

        if (existing) {
            return existing;
        }

        const pending = this.pendingPipelines.get(key);

        if (pending) {
            return pending;
        }

        const load = this.loadPipeline(key, task, model, onProgress);
        this.pendingPipelines.set(key, load);

        try {
            return await load;
        } finally {
            this.pendingPipelines.delete(key);
        }
    }

    private async loadPipeline(
        key: string,
        task: string,
        model: string,
        onProgress?: OnProgress
    ): Promise<PipelineInstance> {
        const installed = this.localFilesOnly
            ? isStorePackageInstalled("@huggingface/transformers")
            : await this.ensureInstalled();

        if (!installed) {
            throw new Error(
                this.localFilesOnly
                    ? "HuggingFace Transformers is not installed; local-files-only mode cannot install it"
                    : "HuggingFace Transformers not available — install was declined or failed"
            );
        }

        if (!this.localFilesOnly) {
            await ensureHfToken();
        }

        let device = await this.resolveDeviceFn(task);

        // Build pipeline options once — reused by retry paths
        const pipelineOpts = (extraSessionOpts?: Record<string, unknown>) => ({
            device,
            ...(this.localFilesOnly ? { local_files_only: true } : {}),
            dtype: task === SPEECH_TASK ? getWhisperDtype(model) : ("q4" as const),
            session_options: {
                extra: SLEEPING_THREADS,
                ...(loadLimit().threads ? { intraOpNumThreads: loadLimit().threads } : {}),
                ...(isFp16Incompatible(model) ? { graphOptimizationLevel: "extended" } : {}),
                ...extraSessionOpts,
            },
            progress_callback: onProgress
                ? (info: HfDownloadProgress) => {
                      if (info.status === "progress" && info.loaded != null && info.total) {
                          const pct = Math.round((info.loaded / info.total) * 100);
                          const file = info.file?.split("/").pop() ?? "";
                          const size = `${formatBytes(info.loaded)}/${formatBytes(info.total)}`;
                          onProgress({
                              phase: "download",
                              percent: pct,
                              message: `Downloading ${file}... ${pct}% (${size})`,
                          });
                      } else if (info.status === "ready") {
                          onProgress({ phase: "load", percent: 100, message: "Model loaded" });
                      }
                  }
                : undefined,
        });

        const start = async (opts?: Record<string, unknown>): Promise<PipelineInstance> => {
            const pipe = await this.loader(task, model, pipelineOpts(opts));
            restBetweenPieces(pipe.model);
            return pipe;
        };

        const load = async (opts?: Record<string, unknown>): Promise<PipelineInstance> => {
            if (device !== "webgpu") {
                return start(opts);
            }

            const onCpu = (error: unknown) => {
                logger.warn({ error, model }, "[transformers-js] the GPU could not run the model; the CPU does");
                device = "cpu";
                return start(opts);
            };

            try {
                return withCpuBehind(await start(opts), onCpu);
            } catch (error) {
                // These two are the same on every device, and are handled below.
                if (/Unauthorized|Access denied|401|InsertedPrecisionFreeCast/.test(messageOf(error))) {
                    throw error;
                }

                return onCpu(error);
            }
        };

        const restoreWarnings = suppressConsoleWarnings({
            patterns: ["Unable to determine content-length"],
        });

        try {
            const pipe = await load();
            restoreWarnings();
            this.pipelines.set(key, pipe);
            return pipe;
        } catch (err) {
            restoreWarnings();
            const msg = messageOf(err);

            // Gated model — prompt for HF token if not configured
            if (
                !this.localFilesOnly &&
                (msg.includes("Unauthorized") || msg.includes("Access denied") || msg.includes("401"))
            ) {
                const token = await this.promptForToken(model);

                if (token) {
                    const retryPipe = await load();
                    this.pipelines.set(key, retryPipe);
                    return retryPipe;
                }

                throw new Error(
                    `Model "${model}" requires a HuggingFace token. Run: ${aiConfigCommand()} → Hugging Face token`
                );
            }

            // ONNX Runtime CPU bug: fp16 models crash with InsertedPrecisionFreeCast
            // on certain architectures. Auto-retry with lowered graph optimization.
            if (msg.includes("InsertedPrecisionFreeCast") && !isFp16Incompatible(model)) {
                logger.warn(
                    `[getPipeline] fp16 ONNX RT crash for "${model}". Retrying with graphOptimizationLevel=extended.`
                );
                markFp16Incompatible(model);

                const retryPipe = await load({ graphOptimizationLevel: "extended" });
                this.pipelines.set(key, retryPipe);
                return retryPipe;
            }

            if (!this.localFilesOnly && (msg.includes("Protobuf parsing failed") || msg.includes("Load model"))) {
                await clearCorruptedCache(model);

                throw new Error(
                    `Model "${model}" cache is corrupted. Deleted cached files — retry to re-download.\n` +
                        `Original error: ${msg}`
                );
            }

            throw err;
        }
    }

    dispose(): void {
        for (const pipe of this.pipelines.values()) {
            pipe.dispose().catch((err) => logger.debug({ err }, "[cleanup] best-effort resource cleanup failed"));
        }

        this.pipelines.clear();
    }
}

async function clearCorruptedCache(model: string): Promise<void> {
    const { env: hfEnv } =
        await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
    const cacheDir = hfEnv.cacheDir;

    if (!cacheDir) {
        return;
    }

    const { rmSync } = await import("node:fs");

    // transformers.js uses <cacheDir>/<org>/<model>/ (direct path)
    const directCacheDir = `${cacheDir}/${model}`;
    // HF hub uses <cacheDir>/models--<org>--<model>/ (flattened)
    const hubCacheDir = `${cacheDir}/models--${model.replace(/\//g, "--")}`;

    for (const dir of [directCacheDir, hubCacheDir]) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch (err) {
            logger.debug({ err, dir }, "[transformers-js] cache cleanup failed");
        }
    }
}

/**
 * Ensure env.hf.getKey() is set from the AI config.
 * @huggingface/transformers reads env.hf.getKey() in its fetch wrapper (hub.js).
 */
async function ensureHfToken(): Promise<void> {
    if (env.hf.getKey()) {
        return;
    }

    const { providerApiKey } = await import("../../../providers/resolve");
    const token = await providerApiKey("huggingface").catch(() => undefined);

    if (token) {
        env.testing.set("HUGGINGFACE_TOKEN", token);
        env.testing.set("HF_TOKEN", token);
    }
}

/**
 * Prompt the user for a HuggingFace token when a gated model returns Unauthorized.
 * Opens the token page in the browser, saves the token to the AI config, and sets env.hf.getKey().
 */
async function promptForHfToken(model: string): Promise<string | null> {
    const { isInteractive } = await import("@genesiscz/utils/cli");

    if (!isInteractive()) {
        return null;
    }

    const p = await import("@genesiscz/utils/prompts/p");
    const pc = (await import("picocolors")).default;
    const HF_TOKEN_URL = "https://huggingface.co/settings/tokens/new?tokenType=fineGrained";

    p.log.warn(
        `Model "${model}" is gated and requires a HuggingFace access token.\n\n` +
            `Create a Fine-grained token at:\n` +
            `  ${pc.cyan(HF_TOKEN_URL)}\n\n` +
            `Required permissions:\n` +
            `  ${pc.bold("Repositories")}  → Read access to contents of all repos under your personal namespace\n` +
            `  ${pc.bold("Inference")}     → Make calls to the serverless Inference API`
    );

    const openBrowser = await p.confirm({
        message: "Open HuggingFace token page in browser?",
        initialValue: true,
        cancel: "back",
    });

    if (!p.isCancel(openBrowser) && openBrowser) {
        const { Browser } = await import("@genesiscz/utils/browser");
        await Browser.open(HF_TOKEN_URL);
    }

    const token = await p.text({
        message: "Paste your HuggingFace token:",
        placeholder: "hf_...",
        validate: (val) => {
            if (!val?.trim()) {
                return "Token is required";
            }

            if (!val.startsWith("hf_")) {
                return "HuggingFace tokens start with hf_";
            }
        },
        cancel: "back",
    });

    if (p.isCancel(token)) {
        return null;
    }

    const tokenStr = (token as string).trim();

    // Save to the AI config as a huggingface account
    const { setProviderApiKey } = await import("../../../config/account-ops");
    await setProviderApiKey({ provider: "huggingface", name: "hf-cloud", apiKey: tokenStr });

    // Set for current session — @huggingface/transformers reads HF_TOKEN in hub.js
    env.testing.set("HUGGINGFACE_TOKEN", tokenStr);
    env.testing.set("HF_TOKEN", tokenStr);

    p.log.success("HuggingFace token saved to AI config.");
    return tokenStr;
}
