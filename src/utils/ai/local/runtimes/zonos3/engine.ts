import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fadeAtEnd } from "@genesiscz/utils/audio/speech-end";
import { levelSpeech } from "@genesiscz/utils/audio/speech-level";
import { logger } from "@genesiscz/utils/logger";
import { usesPart } from "../../../voices/settings";
import { getLearnedVoice, listLearnedVoices, voiceDir } from "../../../voices/store";
import type { LearnedVoice } from "../../../voices/types";
import { modelSize, totalBytes } from "../../artifacts/model-files";
import type { Zonos3Delivery } from "./cues";
import { ZONOS3_BUILD_SCRIPT, ZONOS3_FILES, ZONOS3_MODEL, type Zonos3Store, zonos3Store } from "./files";
import { lengthFault, spokenPart } from "./length";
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
/** A take that is far off is made again with the next seed. One of a short text is off more often, and lasts 0.2 s to make. */
const SHORT_TEXT = 30;
const takesFor = (text: string): number => (text.trim().length < SHORT_TEXT ? 8 : 4);
/** Somebody waits for the sentence, and without this file it is spoken too. */
const CUES_FILE_TIMEOUT_MS = 20_000;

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
        /** How the cues of the text want it. Null: as the voice speaks by itself. */
        delivery?: Zonos3Delivery | null;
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
/** A few words in the middle of a sentence seldom fade that far. An end with a tenth of the loudness is not heard as a cut. */
const HEARD_CUT_DB = 20;
/** Less than each wrong length: a cut sound is the smaller fault of the two. */
const CUT_FAULT = 0.1;
const cutFault = (fadeDb: number): number => CUT_FAULT * Math.max(0, 1 - Math.max(0, fadeDb) / FADED_DB);

const languages = new Intl.DisplayNames(["en"], { type: "language" });
const nameOf = (language: string): string => languages.of(language) ?? language;

/** The small file of a voice. Without it the voice can only be learned again, so the words say that and name no path. */
function fileOf(voice: LearnedVoice, name: string): Buffer {
    const path = join(voiceDir(voice.id), name);

    if (!existsSync(path)) {
        throw new Error(
            `A file of the voice "${voice.name}" is no longer on this Mac (${name}). Learn the voice again in the Voices window.`
        );
    }

    return readFileSync(path);
}

/** What the program is asked for one voice, read from its small file and checked. */
function speakerOf(voice: LearnedVoice): Record<string, unknown> {
    if (voice.way === "fingerprint") {
        const bytes = fileOf(voice, FINGERPRINT_FILE);
        checkFingerprint(bytes);
        return { speaker_mode: "embedding", speaker_embedding_base64: bytes.toString("base64") };
    }

    if (voice.way === "codes") {
        const rows = codeRows(fileOf(voice, CODES_FILE));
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
    let serverFiles = "";

    const present = (): boolean => store.missingBytes("speak") === 0 && store.command("zonos3-server") !== null;

    /** The full-size one only when a person chose it and it is here, so a file that is gone never stops a voice. */
    const decoderNow = (): string => {
        const isFull = usesPart(ZONOS3_MODEL, "full-sound") && store.missingBytes("full-sound") === 0;
        return store.path(isFull ? ZONOS3_FILES["full-sound"][0].path : ZONOS3_FILES.speak[1].path);
    };

    /** So small that nobody is asked: 205 KB beside the 1.1 GB that a person loaded for this voice. */
    const followsCues = async (): Promise<boolean> => {
        try {
            await store.load("delivery", { signal: AbortSignal.timeout(CUES_FILE_TIMEOUT_MS) });
            return true;
        } catch (error) {
            logger.warn({ error }, "[zonos3] the file that follows the cues could not be loaded");
            return false;
        }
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
        const steer = store.missingBytes("delivery") === 0 ? store.path(ZONOS3_FILES.delivery[0].path) : null;
        const files = [decoder, steer].join("\n");

        // Another folder is other files too, because their paths begin with it.
        if (server && serverFiles !== files) {
            void server.stop();
            server = null;
        }

        serverFiles = files;
        server ??= createZonos3Server({
            command,
            model: store.path(ZONOS3_FILES.speak[0].path),
            decoder,
            steer,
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

        async speak({ text, voice: id, language, delivery: wanted = null }) {
            if (!id) {
                throw new Error("Name a learned voice: ZONOS3-Mini has no voice of its own here.");
            }

            const voice = getLearnedVoice(id);

            if (voice.provider !== "zonos3") {
                throw new Error(`The voice "${voice.name}" was learned by ${voice.provider}, not by ZONOS3-Mini.`);
            }

            const speaker = speakerOf(voice);
            const delivery = wanted && (await followsCues()) ? wanted : null;
            const uncued =
                wanted && !delivery
                    ? "The small file that follows the cues could not be loaded, so the voice speaks as it does without them."
                    : null;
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

            const takes = takesFor(text);
            let best: { wav: Buffer; fault: number; seconds: number; fits: boolean; fadeDb: number } | undefined;

            for (let seed = 1; seed <= takes; seed++) {
                const made = await running.generate({
                    text,
                    language: code,
                    stream: false,
                    format: "wav",
                    seed,
                    text_normalization: true,
                    ...speaker,
                    ...(delivery ? { controls: delivery.controls } : {}),
                });
                const whole = Buffer.from(made.buffer, made.byteOffset, made.byteLength);
                const { wav, seconds } = spokenPart(whole);
                const off = lengthFault(seconds, text, delivery?.length);
                const fadeDb = delivery?.endsSoftly ? FADED_DB : (fadeAtEnd(whole) ?? FADED_DB);
                const fault = off + cutFault(fadeDb);

                if (fault === 0) {
                    return { wav: levelSpeech(wav, delivery?.levelDb), note: uncued };
                }

                logger.debug(
                    { voice: voice.id, seed, seconds, fadeDb, characters: text.length },
                    "[zonos3] a take is off"
                );

                if (!best || fault < best.fault) {
                    best = { wav, fault, seconds, fits: off === 0, fadeDb };
                }
            }

            if (!best) {
                throw new Error("ZONOS3-Mini made no take of this sentence.");
            }

            const fault = best.fits
                ? "was spoken to its end. The last sound of this one can be cut."
                : `had a length that fits the words. The closest one lasts ${best.seconds.toFixed(1)} s.`;
            const doubt =
                best.fits && best.fadeDb >= HEARD_CUT_DB
                    ? null
                    : `None of ${takes} takes ${fault} Listen to it before you use it.`;
            const quick =
                !best.fits && text.trim().length < SHORT_TEXT && voice.way === "fingerprint"
                    ? "A voice that was learned the quick way adds sounds to a short text. The exact way is cleaner there."
                    : null;
            // One voice that was learned from English needed 18 s for a Czech text, and the same person's Czech one 10 s.
            const own = voice.language.split("-")[0];
            const foreign =
                !best.fits && own !== short
                    ? `This voice was learned from ${nameOf(own)}, and the text is ${nameOf(short)}: one that was learned from ${nameOf(short)} fits it better.`
                    : null;
            return {
                wav: levelSpeech(best.wav, delivery?.levelDb),
                note: [doubt, foreign, quick, uncued].filter(Boolean).join(" ") || null,
            };
        },
    };
}

/** One for the process, so the model is loaded once. */
export const zonos3 = createZonos3Engine();
