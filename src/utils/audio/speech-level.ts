import { loudness } from "@genesiscz/utils/music/loudness";
import { limit } from "@genesiscz/utils/music/space";
import { pcm16, samplesOfWav, wavOfPcm16 } from "./wav";

/** What the voices of macOS have. The cloud voices are 3 to 7 LU under it. */
const SPEECH_LUFS = -16;
const CEILING = 10 ** (-1.5 / 20);
/** More than this only lifts the noise of a take that is nearly silent. */
const MOST_GAIN_DB = 30;
const RATE_AT = 24;

/**
 * Speech at the loudness of the other voices. A model gives a voice back as loud as the recording it was learned from,
 * and somebody who sits away from the microphone is then 16 LU too quiet. Another file than a WAV of one channel with
 * 16 bits comes back as it is, and silence too. The meter and the limiter count in windows for 48 kHz, which at
 * 44.1 kHz are a tenth longer. A whisper stays under that loudness, by `offsetDb`.
 */
export function levelSpeech(wav: Buffer, offsetDb = 0): Buffer {
    const rate = wav.length >= RATE_AT + 4 ? wav.readUInt32LE(RATE_AT) : 0;
    const samples = samplesOfWav(wav, rate);

    if (!samples) {
        return wav;
    }

    const sound = { left: samples, right: new Float32Array(samples.length) };
    // A word under 400 ms has no loudness by the standard, only the one of what it fills.
    const { lufs, reach } = loudness(sound);
    const heard = lufs ?? reach;

    if (heard === null) {
        return wav;
    }

    const factor = 10 ** (Math.min(MOST_GAIN_DB, SPEECH_LUFS + offsetDb - heard) / 20);

    for (let at = 0; at < samples.length; at++) {
        samples[at] *= factor;
    }

    limit(sound, CEILING);
    return wavOfPcm16(pcm16([samples]), rate);
}
