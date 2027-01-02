import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fadeAtEnd } from "@genesiscz/utils/audio/speech-end";
import { levelSpeech } from "@genesiscz/utils/audio/speech-level";
import { logger } from "@genesiscz/utils/logger";
import { usesPart } from "../../../voices/settings";
import { getLearnedVoice, listLearnedVoices, voiceDir } from "../../../voices/store";
import type { LearnedVoice } from "../../../voices/types";
import { modelSize, totalBytes } from "../../artifacts/model-files";
import { ZONOS3_BUILD_SCRIPT, ZONOS3_FILES, ZONOS3_MODEL, type Zonos3Store, zonos3Store } from "./files";
import { lengthFault, wavSeconds } from "./length";
import { checkFingerprint, codeRows } from "./npy";
import { createZonos3Server, type Zonos3Server } from "./server";

/** Our name of a language, and what the program calls it. */
const LANGUAGES = new Map([
    ["cs", "cs"],
    ["sk", "sk"],
    ["en", "en_us"],
]);
export const FINGERPRINT_FILE = "embedding.npy";
export const CODES_FILE = "codes.npy";
/** A take that is far off is made again with the next seed, this many times. */
const RETAKES = 3;

export interface Zonos3Take {
    wav: Uint8Array;
    /** Set when no take had a length that fits its words. */
    note: string | null;
}

export interface Zonos3Engine {
    voices(): LearnedVoice[];
    /** `language` can be worked out from the language of the voice. Without one it is that language. */
    speak(input: {
        text: string;
        voice?: string;
        language?: string | ((own: string) => Promise<string>);
    }): Promise<Zonos3Take>;
    present(): boolean;
    server: () => Zonos3Server | null;
    stop(): Promise<void>;
}

/**
 * The model can stop inside the last sound. Of 40 short takes on 2026-12-31 the last sound of 32 faded by 28 dB or more,
 * and 8 stopped before that. The same seed gives the same take, so a sentence that is cut stays cut until another one.
 */
const FADED_DB = 28;
const isCut = (wav: Buffer): boolean => (fadeAtEnd(wav) ?? FADED_DB) < FADED_DB;
/** Less than each wrong length: a cut sound is the smaller fault of the two. */
const CUT_FAULT = 0.1;

/** What the program is asked for one voice, read from its small file and checked. */
function speakerOf(voice: LearnedVoice): Record<string, unknown> {
    if (voice.way === "fingerprint") {
        const bytes = readFileSync(join(voiceDir(voice.id), FINGERPRINT_FILE));
        checkFingerprint(bytes);
        return { speaker_mode: "embedding", speaker_embedding_base64: bytes.toString("base64") };
    }

    if (voice.way === "codes") {
        const rows = codeRows(readFileSync(join(voiceDir(voice.id), CODES_FILE)));
        return { speaker_mode: "reference", speaker_reference_codes: rows };
    }

    throw new Error(`The voice "${voice.name}" was learned in a way that is not known here: ${voice.way}`);
}

export function createZonos3Engine({
    store = zonos3Store,
    idleMs,
    startTimeoutMs,
}: {
    store?: Zonos3Store;
    idleMs?: number;
    startTimeoutMs?: number;
} = {}): Zonos3Engine {
    let server: Zonos3Server | null = null;
    let serverDecoder = "";

    const present = (): boolean => store.missingBytes("speak") === 0 && store.command("zonos3-server") !== null;

    /** The full-size one only when a person chose it and it is here, so a file that is gone never stops a voice. */
    const decoderNow = (): string => {
        const isFull = usesPart(ZONOS3_MODEL, "full-sound") && store.missingBytes("full-sound") === 0;
        return store.path(isFull ? ZONOS3_FILES["full-sound"][0].path : ZONOS3_FILES.speak[1].path);
    };

    const serverNow = (): Zonos3Server => {
        if (store.missingBytes("speak") > 0) {
            const size = modelSize(totalBytes(ZONOS3_FILES.speak));
            throw new Error(`The voice model ZONOS3-Mini is not on this Mac yet. It is ${size}.`);
        }

        const command = store.command("zonos3-server");

        if (!command) {
            throw new Error(`ZONOS3-Mini has no program on this Mac yet. It is built with ${ZONOS3_BUILD_SCRIPT}.`);
        }

        const decoder = decoderNow();

        // Another folder is another decoder too, because its path begins with it.
        if (server && serverDecoder !== decoder) {
            void server.stop();
            server = null;
        }

        serverDecoder = decoder;
        server ??= createZonos3Server({
            command,
            model: store.path(ZONOS3_FILES.speak[0].path),
            decoder,
            cwd: store.dir(),
            log: store.path("server.log"),
            idleMs,
            startTimeoutMs,
        });
        return server;
    };

    return {
        present,
        server: () => server,
        stop: async () => server?.stop(),
        voices: () => listLearnedVoices().filter((voice) => voice.provider === "zonos3"),

        async speak({ text, voice: id, language }) {
            if (!id) {
                throw new Error("Name a learned voice: ZONOS3-Mini has no voice of its own here.");
            }

            const voice = getLearnedVoice(id);

            if (voice.provider !== "zonos3") {
                throw new Error(`The voice "${voice.name}" was learned by ${voice.provider}, not by ZONOS3-Mini.`);
            }

            const speaker = speakerOf(voice);
            const running = serverNow();
            let asked = language ?? voice.language;

            if (typeof asked === "function") {
                // The model loads in the time that this question takes.
                running.warm();
                asked = await asked(voice.language);
            }

            const short = asked.split("-")[0];
            const code = LANGUAGES.get(short);

            if (!code) {
                throw new Error(`ZONOS3-Mini speaks ${[...LANGUAGES.keys()].join(", ")} here, not ${short}.`);
            }

            let best: { wav: Buffer; fault: number; seconds: number; fits: boolean } | undefined;

            for (let seed = 1; seed <= 1 + RETAKES; seed++) {
                const made = await running.generate({
                    text,
                    language: code,
                    stream: false,
                    format: "wav",
                    seed,
                    text_normalization: true,
                    ...speaker,
                });
                const wav = Buffer.from(made.buffer, made.byteOffset, made.byteLength);
                const seconds = wavSeconds(wav);
                const [off, cut] = [lengthFault(seconds, text), isCut(wav)];
                const fault = off + (cut ? CUT_FAULT : 0);

                if (fault === 0) {
                    return { wav: levelSpeech(wav), note: null };
                }

                logger.warn({ voice: voice.id, seed, seconds, cut, characters: text.length }, "[zonos3] a take is off");

                if (!best || fault < best.fault) {
                    best = { wav, fault, seconds, fits: off === 0 };
                }
            }

            if (!best) {
                throw new Error("ZONOS3-Mini made no take of this sentence.");
            }

            const fault = best.fits
                ? "was spoken to its end. The last sound of this one can be cut."
                : `had a length that fits the words. The closest one lasts ${best.seconds.toFixed(1)} s.`;
            return {
                wav: levelSpeech(best.wav),
                note: `None of ${1 + RETAKES} takes ${fault} Listen to it before you use it.`,
            };
        },
    };
}

/** One for the process, so the model is loaded once. */
export const zonos3 = createZonos3Engine();
