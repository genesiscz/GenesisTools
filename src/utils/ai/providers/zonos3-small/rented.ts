import { HELD_IDS } from "@genesiscz/utils/ai/cues/catalog";
import type { CuedText, SpokenPiece } from "@genesiscz/utils/ai/cues/read";
import type { MarkedCues } from "@genesiscz/utils/ai/cues/types";
import { writeMarks } from "@genesiscz/utils/ai/cues/write";
import { readWav } from "@genesiscz/utils/audio/wav";
import { APICallError } from "ai";
import type { Zonos3SmallDialect } from "./engine";

/** The longest text of one request, and what one server request may take: the server ends it after 180 s. */
const MAX_CHARS = 1000;
const TIMEOUT_MS = 200_000;
/** A shorter pause tag is dropped by the model. */
const LEAST_PAUSE_SEC = 0.35;
const LANGUAGES: readonly string[] = ["cs", "sk", "en"];

/** Only what the trial of 2027-01-01 heard: a whisper, a laugh and a pause. A "[normal]" ends the whisper. */
function writeRentedCues(script: CuedText): string {
    let whispering = false;
    return writeMarks(script, {
        pause: (seconds) => `[pause:${Math.max(LEAST_PAUSE_SEC, seconds)}]`,
        sound: (cue) => (cue === "laugh" ? "[laughs]" : ""),
        stress: (words) => words,
        speech: (text: string, manner: SpokenPiece["manner"]) => {
            const whispers = manner.volume?.cue === "whisper";
            const tag = whispers === whispering ? "" : whispers ? "[whispering]" : "[normal]";
            whispering = whispers;
            return [tag, text].filter(Boolean).join(" ");
        },
    });
}

export const RENTED_CUES: MarkedCues = {
    by: "marks",
    can: ["pause", "laugh", ...HELD_IDS.filter((id) => id === "whisper")],
    readsBrackets: true,
    write: writeRentedCues,
};

/** A sound under one second for more than 40 letters, or no sound at all, is not the sentence. */
export function isCutSound(audio: Buffer, text: string): boolean {
    const sound = readWav(audio);

    if (!sound || sound.samples.length === 0) {
        return true;
    }

    const letters = text.replace(/\[[^\]]*\]/g, "").match(/\p{L}/gu)?.length ?? 0;
    return letters > 40 && sound.samples.length / sound.rate < 1;
}

/** Our own server on a rented GPU. It takes the voice as codes with each request. */
export function rentedDialect({
    codes,
    seed = () => Math.floor(Math.random() * 2 ** 31),
}: {
    codes: readonly (readonly number[])[];
    seed?: () => number;
}): Zonos3SmallDialect {
    return {
        type: "gpu",
        providerId: "gpu",
        path: "/v1/audio/speech",
        cues: RENTED_CUES,
        timeoutMs: TIMEOUT_MS,
        maxChars: MAX_CHARS,
        body: ({ text, options }) => {
            const language = options?.language?.split("-")[0];
            return {
                input: text,
                ref_audio_codes: codes,
                ...(language && LANGUAGES.includes(language) ? { language } : {}),
                response_format: "wav",
                stream: false,
                seed: seed(),
            };
        },
        refusal: (status, said) => {
            if (status === 401) {
                return "The rented GPU does not take the key of this account (401).";
            }

            const why = /"message":\s*"([^"]*)"/.exec(said)?.[1];
            return `The rented GPU did not speak this sentence (${status}${why ? `: ${why}` : ""}).`;
        },
        // A request that found the GPU asleep or out of money is not sent again by itself.
        shouldRetry: (error) => APICallError.isInstance(error) && (error.statusCode ?? 0) >= 500,
        isCut: isCutSound,
    };
}
