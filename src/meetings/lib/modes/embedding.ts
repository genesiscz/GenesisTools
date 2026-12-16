import { SPEAKER_EMBEDDING_RATE } from "@genesiscz/utils/ai/local/runtimes/sherpa/speaker-embedding";
import { localVoiceBackend, VoiceUnavailableError } from "@genesiscz/utils/meetings/voice";
import { type PhysicalAddress, pcmDigest } from "./address";
import {
    sampleVoiceWindows,
    type VoiceSamplingInput,
    type VoiceWindow,
    type VoiceWindowSelection,
    voiceSamplingDigest,
} from "./sampling";

type EncodedVoice = { kind: "ok"; embedding: readonly number[] } | { kind: "unavailable" | "failed"; reason: string };

export interface VoiceWindowEncoder {
    readonly id: string;
    /** Identity of the actual model space, including the asset hash for native assets. */
    readonly model: string;
    readonly sampleRate: number;
    embed(samples: Float32Array, signal?: AbortSignal): EncodedVoice | Promise<EncodedVoice>;
}

export type WindowEmbedding = EncodedVoice & {
    readonly window: VoiceWindow;
    readonly address: PhysicalAddress;
    readonly pcmDigest: string;
    readonly encoder: string;
    readonly model: string;
};

/** Opens the same installed embedding model as the current matcher, without provisioning assets. */
export function installedVoiceWindowEncoder():
    | { kind: "ok"; value: VoiceWindowEncoder }
    | { kind: "unavailable" | "failed"; reason: string } {
    try {
        const backend = localVoiceBackend();
        return {
            kind: "ok",
            value: {
                id: "sherpa-campplus-f32le/1",
                model: backend.model,
                sampleRate: SPEAKER_EMBEDDING_RATE,
                embed(samples) {
                    const result = backend.embed(samples);
                    return "embedding" in result
                        ? { kind: "ok", embedding: result.embedding }
                        : { kind: "unavailable", reason: result.unavailable };
                },
            },
        };
    } catch (error) {
        return {
            kind: error instanceof VoiceUnavailableError ? "unavailable" : "failed",
            reason: error instanceof Error ? error.message : String(error),
        };
    }
}

/** Re-evaluate the exact extraction for every batch. Neither the old persistent line cache nor a global cache is used. */
export async function embedVoiceWindows(options: {
    input: VoiceSamplingInput;
    selection: VoiceWindowSelection;
    encoder: VoiceWindowEncoder;
    signal?: AbortSignal;
}): Promise<WindowEmbedding[]> {
    const { input, selection, encoder, signal } = options;
    signal?.throwIfAborted();
    if (selection.upstreamDigest !== voiceSamplingDigest(input)) {
        throw new Error("Embedding selection belongs to different upstream inputs");
    }

    const { windows } = sampleVoiceWindows(selection.selector, input);
    if (
        selection.version !== 1 ||
        selection.windows.length !== windows.length ||
        windows.some((window, i) => {
            const supplied = selection.windows[i];
            return (
                supplied?.fromSample !== window.fromSample ||
                supplied.toSample !== window.toSample ||
                supplied.canTeach !== window.canTeach
            );
        })
    ) {
        throw new Error("Embedding selection contains an unverified physical window");
    }

    const results: WindowEmbedding[] = [];
    for (const window of windows) {
        signal?.throwIfAborted();
        const samples = input.pcm.copySamples(window);
        const provenance = {
            window,
            address: input.pcm.address,
            pcmDigest: pcmDigest(samples),
            encoder: encoder.id,
            model: encoder.model,
        };
        if (
            encoder.sampleRate !== input.pcm.address.sampleRate ||
            (input.upstream.model !== undefined && encoder.model !== input.upstream.model)
        ) {
            results.push({
                ...provenance,
                kind: "unavailable",
                reason: "Encoder requires a different sample rate or model",
            });
            continue;
        }

        try {
            const encoded = await encoder.embed(samples, signal);
            signal?.throwIfAborted();
            if (encoded.kind !== "ok") {
                results.push({ ...provenance, kind: encoded.kind, reason: encoded.reason });
            } else if (encoded.embedding.every(Number.isFinite) && encoded.embedding.some((value) => value !== 0)) {
                results.push({ ...provenance, kind: "ok", embedding: [...encoded.embedding] });
            } else {
                results.push({ ...provenance, kind: "failed", reason: "Encoder returned an invalid embedding" });
            }
        } catch (error) {
            signal?.throwIfAborted();
            results.push({
                ...provenance,
                kind: "failed",
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return results;
}
