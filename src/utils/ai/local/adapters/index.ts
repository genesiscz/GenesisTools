import type { LanguageModel } from "ai";
import { MACOS_MEDIA } from "../../catalog/media/macos";
import { SUPERTONIC_MEDIA } from "../../catalog/media/supertonic";
import { ZONOS3_MEDIA } from "../../catalog/media/zonos3";
import { AICoreMLProvider } from "../../providers/AICoreMLProvider";
import { AIDarwinKitProvider } from "../../providers/AIDarwinKitProvider";
import { AILocalProvider } from "../../providers/AILocalProvider";
import { AIMacOSTextToSpeechProvider } from "../../providers/AIMacOSTextToSpeechProvider";
import { AIOllamaProvider } from "../../providers/AIOllamaProvider";
import { toEmbeddingModel } from "../../providers/embedding-adapter";
import type {
    BindContext,
    Capability,
    MediaFeatures,
    ProviderBinding,
    ProviderPlugin,
} from "../../providers/plugin-types";
import { toSpeechModel } from "../../providers/speech-adapter";
import { toTranscriptionModel } from "../../providers/transcription-adapter";
import type { AIEmbeddingProvider, AITextToSpeechProvider, AITranscriptionProvider } from "../../types";
import { ArtifactStore } from "../artifacts";
import { byTask, type LocalModelDescriptor } from "../descriptors";
import { supertonic } from "../runtimes/sherpa/supertonic";
import { zonos3Store } from "../runtimes/zonos3/files";

/**
 * On-device and self-hosted runtimes, exposed to the provider-plugin layer.
 *
 * The descriptor catalogue decides which models belong to which plugin (a
 * descriptor's `provider` IS the plugin id) and the artifact store answers
 * whether their weights are already on disk. What each plugin still owns is how
 * to construct its runtime, because a runtime instance holds a loaded model:
 * one is created per model id and cached on the binding, and `dispose()` tears
 * all of them down together, which is why task facades must call it.
 */

/** Account-level settings a runtime needs at construction. */
interface LocalRuntimeContext {
    /** `account.endpoint`: where a self-hosted runtime actually lives. */
    endpoint?: string;
}

interface LocalPluginSpec {
    id: string;
    capabilities: Capability[];
    /** Runtimes load a model at construction, so this is per model id. */
    createEmbedder?: (modelId: string, runtime: LocalRuntimeContext) => AIEmbeddingProvider;
    /** Same contract for speech-to-text: one runtime per model id, cached on the binding. */
    createTranscriber?: (modelId: string, runtime: LocalRuntimeContext) => AITranscriptionProvider;
    /** Text-to-speech. `Synthesizer` uses the rich engine directly; this is for byte consumers. */
    createSpeaker?: (modelId: string, runtime: LocalRuntimeContext) => AITextToSpeechProvider;
    media?: MediaFeatures;
}

/**
 * `capabilities` describes what the BINDING can serve, which is narrower than
 * what the underlying runtime class can do.
 *
 * `AILocalProvider` and `AIOllamaProvider` both implement `summarize()` and
 * `translate()` as their own methods, but a binding serves those two verbs
 * through `language()`, and no local runtime is wrapped as an ai-sdk
 * `LanguageModel` yet, so `language()` throws. Advertising them here made
 * capability-based selection route `ai.summarize()` to a plugin that then threw
 * at the point of use. They come back the moment a language adapter exists.
 */
const SPECS: LocalPluginSpec[] = [
    {
        id: "local-hf",
        capabilities: ["embed", "transcribe"],
        createEmbedder: () => new AILocalProvider(),
        // Whisper via transformers.js. The model id reaches the runtime through
        // the per-call options rather than the constructor, so one instance
        // serves whichever whisper the descriptor catalogue named.
        createTranscriber: () => new AILocalProvider(),
    },
    {
        id: "ollama",
        capabilities: ["embed"],
        createEmbedder: (modelId: string, { endpoint }: LocalRuntimeContext) =>
            new AIOllamaProvider({ defaultModel: modelId, ...(endpoint ? { baseUrl: endpoint } : {}) }),
    },
    {
        id: "coreml",
        capabilities: ["embed"],
        // Apple's built-in contextual embedder: no artifact to download. The
        // declared 512 disagrees with the `coreml-contextual` descriptor's 768
        // and is kept as-is — the true width comes back from the native call,
        // and reconciling that metadata is a data question, not a restructuring
        // one.
        createEmbedder: (modelId: string) => new AICoreMLProvider({ modelId, contextual: true, dimensions: 512 }),
    },
    {
        id: "darwinkit",
        capabilities: ["embed", "classify", "sentiment"],
        createEmbedder: () => new AIDarwinKitProvider(),
    },
    {
        // macOS `say`. One engine for every voice, so the model id is ignored:
        // the voice is a call option, not a model (tasks/task-models.ts names it
        // "system" purely so the ladder has something to resolve).
        id: "macos",
        capabilities: ["tts"],
        createSpeaker: () => new AIMacOSTextToSpeechProvider(),
        media: { offers: MACOS_MEDIA, repeat: { how: "ask" } },
    },
    {
        // No "tts" capability on purpose: capability-based selection is how `tools say` picks a voice, and these
        // voices are only for media orders (the Studio), which reach the engine by the plugin id.
        id: "supertonic",
        capabilities: [],
        media: {
            offers: SUPERTONIC_MEDIA,
            repeat: { how: "ask" },
            download: { present: () => supertonic.present(), load: (input) => supertonic.load(input) },
        },
    },
    {
        // Like supertonic: only media orders reach it, by the plugin id.
        id: "zonos3",
        capabilities: [],
        media: {
            offers: ZONOS3_MEDIA,
            repeat: { how: "ask" },
            download: {
                present: () => zonos3Store.missingBytes("speak") === 0,
                load: (input) => zonos3Store.load("speak", input),
            },
        },
    },
];

/** One catalogue entry plus whether its weights are already on disk. */
export interface LocalModelState {
    descriptor: LocalModelDescriptor;
    /** True when nothing needs downloading — including models with no artifacts of ours. */
    cached: boolean;
}

/** The embedding models this plugin can serve, straight from the catalogue. */
export function descriptorsFor(pluginId: string): ReadonlyArray<LocalModelDescriptor> {
    return byTask("embed").filter((descriptor) => descriptor.provider === pluginId);
}

/**
 * The same list with cached-state resolved through the artifact store. The
 * store is injectable so callers (and tests) can point it at a scratch root
 * instead of the real cache.
 */
export async function modelStatesFor(pluginId: string, store?: ArtifactStore): Promise<LocalModelState[]> {
    const artifacts = store ?? ArtifactStore.default();
    const states: LocalModelState[] = [];

    for (const descriptor of descriptorsFor(pluginId)) {
        const resolved = await artifacts.ensure(descriptor.artifacts);
        states.push({ descriptor, cached: resolved.every((r) => r.cached) });
    }

    return states;
}

function buildPlugin(spec: LocalPluginSpec): ProviderPlugin {
    return {
        id: spec.id,
        kind: "local",
        capabilities: new Set(spec.capabilities),
        credential: { fields: [], envKeys: [] },
        ...(spec.media ? { media: spec.media } : {}),

        async bind(ctx: BindContext): Promise<ProviderBinding> {
            // Keyed by task as well as model id: a runtime instance holds ONE
            // loaded model, so an embedder and a transcriber for the same id are
            // still two native handles, and `dispose()` has to free both.
            const runtimes = new Map<string, { dispose?(): void }>();
            const { createEmbedder, createTranscriber, createSpeaker } = spec;
            const runtimeCtx: LocalRuntimeContext = ctx.account.endpoint ? { endpoint: ctx.account.endpoint } : {};

            function runtimeFor<T extends { dispose?(): void }>(
                task: string,
                modelId: string,
                create: (id: string, runtime: LocalRuntimeContext) => T
            ): T {
                const key = `${task}:${modelId}`;
                const existing = runtimes.get(key) as T | undefined;

                if (existing) {
                    return existing;
                }

                const created = create(modelId, runtimeCtx);
                runtimes.set(key, created);
                return created;
            }

            return {
                accountId: ctx.account.id,
                providerId: spec.id,
                billed: false,
                language: (modelId: string): LanguageModel => {
                    throw new Error(
                        `${spec.id} has no chat model (${modelId}); it provides ${spec.capabilities.join(", ")}.`
                    );
                },
                ...(createEmbedder
                    ? {
                          embedding: (modelId: string) =>
                              toEmbeddingModel({
                                  provider: runtimeFor("embed", modelId, createEmbedder),
                                  providerId: spec.id,
                                  modelId,
                              }),
                      }
                    : {}),
                ...(createTranscriber
                    ? {
                          transcription: (modelId: string) =>
                              toTranscriptionModel({
                                  provider: runtimeFor("transcribe", modelId, createTranscriber),
                                  providerId: spec.id,
                                  modelId,
                              }),
                      }
                    : {}),
                ...(createSpeaker
                    ? {
                          speech: (modelId: string) =>
                              toSpeechModel({
                                  provider: runtimeFor("tts", modelId, createSpeaker),
                                  providerId: spec.id,
                                  modelId,
                              }),
                      }
                    : {}),
                dispose: () => {
                    for (const runtime of runtimes.values()) {
                        runtime.dispose?.();
                    }

                    runtimes.clear();
                },
            };
        },

        async health() {
            // Plugin-level, so there is no account and no endpoint: a self-hosted
            // runtime is probed at its default address here, and an account that
            // overrides `endpoint` is only reached through `bind`.
            const probe = spec.createEmbedder?.("probe", {});

            if (!probe) {
                return { ok: true, detail: `${spec.id} needs no credential` };
            }

            try {
                const available = await probe.isAvailable();
                return { ok: available, detail: available ? "runtime available" : "runtime unavailable" };
            } finally {
                probe.dispose?.();
            }
        },
    };
}

export const localPlugins: ProviderPlugin[] = SPECS.map(buildPlugin);
