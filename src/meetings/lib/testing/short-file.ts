import type { LiveLine } from "@app/wisprflow/lib/live";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

/** Where the microphone lost sound, how much, and until when each side speaks. */
export const LOSS = { fromSec: 300, shiftSec: 200, micUntilSec: 900, callUntilSec: 660 };
export const HOST = "Alex Elm";
export const GUEST = "Robin Vale";

const SYLLABLES = ["ba", "ko", "li", "mu", "ne", "ro", "su", "ta", "ve", "zi"];

/** Ten words that no other line has in this order. */
function wordsOf(seed: number): string {
    return Array.from({ length: 10 }, (_, index) =>
        [...String((seed * 37 + index * 101) % 1000).padStart(3, "0")].map((digit) => SYLLABLES[Number(digit)]).join("")
    ).join(" ");
}

interface Said {
    id: string;
    atSec: number;
    channel: "mic" | "system";
    text: string;
}

/**
 * A call in which the source's file lost 200 seconds of the microphone: the host speaks every 10 seconds, except while
 * the sound is lost, and the guest answers 5 seconds later.
 */
export function shortFile(shiftSec = LOSS.shiftSec) {
    const said: Said[] = [];

    for (let atSec = 0, seed = 1; atSec < LOSS.micUntilSec; atSec += 10, seed += 2) {
        if (atSec < LOSS.fromSec || atSec >= LOSS.fromSec + LOSS.shiftSec) {
            said.push({ id: `mic-${atSec}`, atSec, channel: "mic", text: wordsOf(seed) });
        }

        if (atSec < LOSS.callUntilSec) {
            said.push({ id: `call-${atSec + 5}`, atSec: atSec + 5, channel: "system", text: wordsOf(seed + 1) });
        }
    }

    const line = ({ id, atSec, channel, text }: Said): TranscriptEntry & { startSec: number } => ({
        id,
        startSec: atSec,
        speakerId: channel === "mic" ? 1 : 2,
        speaker: channel === "mic" ? HOST : GUEST,
        text,
    });
    const asSaid = said.map(line);
    // What the source writes: the microphone after the loss has the time of the short file.
    const refined = asSaid
        .map((one) => {
            const late = one.speaker === HOST && one.startSec >= LOSS.fromSec;
            return late ? { ...one, startSec: one.startSec - shiftSec } : one;
        })
        .sort((a, b) => a.startSec - b.startSec);
    const live: LiveLine[] = said.map(({ id, atSec, channel, text }) => ({
        id: `live-${id}`,
        text,
        speaker: { id: channel === "mic" ? 1 : 1001, source: channel },
        startRecordingMs: atSec * 1000 + 400,
        endRecordingMs: atSec * 1000 + 3900,
    }));
    return { asSaid, refined, live };
}
