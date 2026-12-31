/**
 * How long a sentence should sound. A take of 23 s where 11 s fit happened, so each one is checked. Measured on 145
 * takes of 2026-12-30: 0.06 to 0.09 s for each character of a long text, up to 0.15 s for a very short one.
 */
const SECONDS_PER_CHARACTER = 0.075;
const LEAD_SEC = 0.5;
/** A digit is spoken as about this many characters more than it is written with. */
const DIGIT_EXTRA = 3.5;

export function expectedSeconds(text: string): number {
    const trimmed = text.trim();
    const digits = trimmed.match(/\d/g)?.length ?? 0;
    return LEAD_SEC + (trimmed.length + digits * DIGIT_EXTRA) * SECONDS_PER_CHARACTER;
}

/**
 * 0 when the length fits; else how far it is off, so the closest of several takes can be picked. `slower` is how much longer
 * the same words may take, because somebody asked for a slow or a sad voice.
 */
export function lengthFault(seconds: number, text: string, slower = 1): number {
    const expected = expectedSeconds(text) * slower;
    const low = expected * 0.6 - 0.3;
    const high = expected * 1.5 + 1.2;

    if (seconds >= low && seconds <= high) {
        return 0;
    }

    return Math.abs(Math.log(Math.max(seconds, 0.05) / expected));
}

/** The length of a PCM WAV file, from its own header. */
export function wavSeconds(wav: Uint8Array): number {
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const name = (at: number) => new TextDecoder("latin1").decode(wav.subarray(at, at + 4));
    let perSecond = 0;

    if (wav.length < 12 || name(0) !== "RIFF" || name(8) !== "WAVE") {
        throw new Error("The voice program did not answer with a WAV file");
    }

    for (let at = 12; at + 8 <= wav.length; ) {
        const size = view.getUint32(at + 4, true);

        if (name(at) === "fmt ") {
            perSecond = view.getUint32(at + 16, true);
        }

        if (name(at) === "data" && perSecond > 0) {
            return Math.min(size, wav.length - at - 8) / perSecond;
        }

        at += 8 + size + (size % 2);
    }

    throw new Error("The WAV file of the voice program has no sound in it");
}
