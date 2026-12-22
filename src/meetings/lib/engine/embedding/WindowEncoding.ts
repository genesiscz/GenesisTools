import { existsSync } from "node:fs";
import { join } from "node:path";
import { DIARIZE_MODEL_DIR } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import {
    createSpeakerEmbedder,
    SPEAKER_EMBEDDING_RATE,
    type SpeakerEmbedder,
} from "@genesiscz/utils/ai/local/runtimes/sherpa/speaker-embedding";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import { defineMeetingPart } from "../modes/defineMeetingPart";
import { embedVoiceWindows, installedVoiceWindowEncoder, type VoiceWindowEncoder } from "./encode";

export const weSpeakerHash = "e9848563da86f263117134dfd7ad63c92355b37de492b55e325400c9d9c39012";
export const weSpeakerFile = () => join(DIARIZE_MODEL_DIR, "wespeaker_en_voxceleb_resnet34_LM.onnx");

type Opened = ReturnType<typeof installedVoiceWindowEncoder>;
type Model = Pick<VoiceWindowEncoder, "model" | "id">;

export abstract class WindowEncoding {
    abstract readonly id: string;
    abstract open(asset?: string): Opened;
    abstract accepts(encoder: Model): boolean;

    readonly encode: typeof embedVoiceWindows = (options) => {
        if (!this.accepts(options.encoder)) {
            throw new Error("The requested encoder does not match the selected meeting model");
        }
        return embedVoiceWindows(options);
    };
}

class CurrentEncoding extends WindowEncoding {
    readonly id = "current";
    open() {
        return installedVoiceWindowEncoder();
    }
    accepts(encoder: Model) {
        return !encoder.model.startsWith("wespeaker:");
    }
}

class WeSpeakerEncoder implements VoiceWindowEncoder {
    readonly model = "wespeaker:" + weSpeakerHash;
    readonly id = "sherpa-wespeaker-f32le/1";
    readonly sampleRate = SPEAKER_EMBEDDING_RATE;
    constructor(private readonly backend: SpeakerEmbedder) {}
    embed({ samples }: { samples: Float32Array }) {
        const result = this.backend.embed(samples);
        return "embedding" in result
            ? { kind: "ok" as const, embedding: result.embedding }
            : { kind: "unavailable" as const, reason: result.unavailable };
    }
}

/** Comparisons must re-encode both sides. A CAM++ reference cannot be relabelled to fit. */
class WeSpeakerEncoding extends WindowEncoding {
    readonly id = "wespeaker";
    accepts(encoder: Model) {
        return encoder.model === "wespeaker:" + weSpeakerHash && encoder.id === "sherpa-wespeaker-f32le/1";
    }
    open(asset = weSpeakerFile()): Opened {
        try {
            if (!existsSync(asset) || sha256File(asset) !== weSpeakerHash) {
                return { kind: "unavailable", reason: "Missing or incompatible speaker model" };
            }
            const backend = createSpeakerEmbedder({ modelFile: asset, threads: 1 });
            if (!backend.model.endsWith(":" + weSpeakerHash)) {
                return { kind: "unavailable", reason: "Speaker model changed while opening" };
            }
            return { kind: "ok", value: new WeSpeakerEncoder(backend) };
        } catch (error) {
            logger.warn({ error, asset }, "cannot open the local speaker encoder");
            return { kind: "failed", reason: "Cannot open the local speaker encoder" };
        }
    }
}

export const encodings = defineMeetingPart<WindowEncoding>()({
    current: () => new CurrentEncoding(),
    wespeaker: () => new WeSpeakerEncoding(),
});
