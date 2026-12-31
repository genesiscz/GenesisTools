import { withoutEdges } from "@genesiscz/utils/audio/pauses";
import { pcm16, readWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";

/**
 * How long a sentence should sound, from its first sound to its last one. A take of 23 s where 11 s fit happened, so each
 * one is checked. Measured on 145 takes of 2026-12-30 and 144 of 2026-12-31: 0.05 to 0.09 s for each character. The take
 * itself is up to 3 s longer, because the model begins and ends with silence.
 */
const SECONDS_PER_CHARACTER = 0.075;
const LEAD_SEC = 0.1;
/** A digit is spoken as about this many characters more than it is written with. */
const DIGIT_EXTRA = 3.5;
/** "CI" is spoken by its letters: "cé í". */
const SPELLED_EXTRA = 2;

export function expectedSeconds(text: string): number {
    const trimmed = text.trim();
    const digits = trimmed.match(/\d/g)?.length ?? 0;
    const spelled = trimmed.match(/\p{Lu}{2,}/gu)?.join("").length ?? 0;
    return LEAD_SEC + (trimmed.length + digits * DIGIT_EXTRA + spelled * SPELLED_EXTRA) * SECONDS_PER_CHARACTER;
}

/**
 * 0 when the length fits; else how far it is off, so the closest of several takes can be picked. A voice that was learned
 * the quick way adds sounds to a short text: "ahoj" lasted 1.6 to 3.7 s, where 0.3 to 0.5 s fit. `slower` is how much
 * longer the same words may take, because somebody asked for a slow or a sad voice.
 */
export function lengthFault(seconds: number, text: string, slower = 1): number {
    const expected = expectedSeconds(text) * slower;
    const low = expected * 0.6 - 0.15;
    const high = expected * 1.5 + 0.3;

    if (seconds >= low && seconds <= high) {
        return 0;
    }

    return Math.abs(Math.log(Math.max(seconds, 0.05) / expected));
}

/** What is said in a take, without the silence before the first sound and after the last one. */
export function spokenPart(take: Uint8Array): { wav: Buffer; seconds: number } {
    const heard = readWav(take);

    if (!heard) {
        throw new Error("The voice program did not answer with a WAV file");
    }

    const said = withoutEdges(heard.samples, heard.rate);
    return { wav: wavOfPcm16(pcm16([said]), heard.rate), seconds: said.length / heard.rate };
}
