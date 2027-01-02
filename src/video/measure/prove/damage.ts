import { join } from "node:path";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { fft } from "@genesiscz/utils/music/spectrum";
import { MADE_RATE, MADE_VOICES, madeSpeech } from "@genesiscz/utils/video/measure/prove/made-voice";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import { filmKey, type ProofFilm } from "./film-reader";

/** What a room, a microphone, an editor or a website does to a voice. */
export interface SoundDamage {
    say: string;
    /** The echoes of a room: how long they need to fall by 60 dB, and how far under the voice itself they are together. */
    room?: { diesSec: number; underDb: number };
    /** Something under the voice, and how many dB its mean power lies under that of the speech. */
    under?: { make: (seconds: number, random: () => number) => Float32Array; db: number };
    /** What ffmpeg does to it, and the kind of file that comes out. */
    ffmpeg?: { args: readonly string[]; extension: "wav" | "m4a" };
}

const samplesFor = (seconds: number) => new Float32Array(Math.round(seconds * MADE_RATE));

/** As much power in each octave (Kellet): a fan, a street, a tape. */
function pinkNoise(seconds: number, random: () => number): Float32Array {
    const samples = samplesFor(seconds);
    let [a, b, c] = [0, 0, 0];

    for (let i = 0; i < samples.length; i++) {
        const white = 2 * random() - 1;
        a = 0.99765 * a + white * 0.099046;
        b = 0.963 * b + white * 0.2965164;
        c = 0.57 * c + white * 1.0526913;
        samples[i] = a + b + c + white * 0.1848;
    }

    return samples;
}

/** Four other people talk at the same time. */
function babble(seconds: number, random: () => number): Float32Array {
    const samples = samplesFor(seconds);

    for (const voice of [MADE_VOICES[0], MADE_VOICES[5], MADE_VOICES[8], MADE_VOICES[10]]) {
        const { samples: one } = madeSpeech({ seconds, voices: { other: voice }, random });

        for (let i = 0; i < samples.length; i++) {
            samples[i] += one[i];
        }
    }

    return samples;
}

/** A tune of three notes at once that changes each half second: the bed of a video. */
function music(seconds: number, random: () => number): Float32Array {
    const samples = samplesFor(seconds);
    const notes = [0, 2, 4, 5, 7, 9, 11, 12];
    const phases = [0, 0, 0];
    let chord = [0, 0, 0];

    for (let i = 0; i < samples.length; i++) {
        if (i % (MADE_RATE / 2) === 0) {
            chord = phases.map((_, k) => 196 * 2 ** ((notes[Math.floor(random() * notes.length)] + 5 * k) / 12));
        }

        for (const [k, hz] of chord.entries()) {
            phases[k] = (phases[k] + hz / MADE_RATE) % 1;
            samples[i] += Math.sin(2 * Math.PI * phases[k]) + 0.4 * Math.sin(4 * Math.PI * phases[k]);
        }
    }

    return samples;
}

/** A room gives the voice back from all sides, and each of these echoes is weaker than the one before. */
function inRoom(
    samples: Float32Array,
    { diesSec, underDb }: { diesSec: number; underDb: number },
    random: () => number
) {
    const echoes = Float64Array.from({ length: Math.round(diesSec * MADE_RATE) }, (_, i) =>
        // The nearest wall is about a metre away.
        i < 0.005 * MADE_RATE ? 0 : (2 * random() - 1) * 10 ** ((-3 * i) / (diesSec * MADE_RATE))
    );
    const power = echoes.reduce((sum, value) => sum + value * value, 0);
    const size = 2 ** Math.ceil(Math.log2(samples.length + echoes.length));
    const [voice, voiceIm, room, roomIm] = Array.from({ length: 4 }, () => new Float64Array(size));
    voice.set(samples);
    room.set(echoes.map((value) => value * Math.sqrt(10 ** (-underDb / 10) / power)));
    room[0] = 1;
    fft(voice, voiceIm);
    fft(room, roomIm);

    // The transform of the conjugate gives the way back.
    for (let i = 0; i < size; i++) {
        const re = voice[i] * room[i] - voiceIm[i] * roomIm[i];
        voiceIm[i] = -(voice[i] * roomIm[i] + voiceIm[i] * room[i]);
        voice[i] = re;
    }

    fft(voice, voiceIm);
    return samples.map((_, i) => voice[i] / size);
}

const wav = (...args: string[]) => ({ args, extension: "wav" }) as const;
const aac = (rate: string) => ({ args: ["-c:a", "aac", "-b:a", rate], extension: "m4a" }) as const;

export const SOUND_DAMAGE: readonly SoundDamage[] = [
    { say: "a clean recording" },
    { say: "noise 30 dB under the voice", under: { make: pinkNoise, db: 30 } },
    { say: "noise 20 dB under the voice", under: { make: pinkNoise, db: 20 } },
    { say: "noise 10 dB under the voice", under: { make: pinkNoise, db: 10 } },
    { say: "other people 20 dB under the voice", under: { make: babble, db: 20 } },
    { say: "music 25 dB under the voice", under: { make: music, db: 25 } },
    { say: "music 15 dB under the voice", under: { make: music, db: 15 } },
    { say: "a living room", room: { diesSec: 0.4, underDb: 5 } },
    { say: "a bare room", room: { diesSec: 0.8, underDb: 2 } },
    { say: "a large hall", room: { diesSec: 1.8, underDb: 2 } },
    { say: "a telephone (300 to 3400 Hz)", ffmpeg: wav("-af", "highpass=f=300:p=2,highpass=f=300:p=2,lowpass=f=3400") },
    { say: "30 dB too quiet", ffmpeg: wav("-af", "volume=-30dB") },
    { say: "AAC at 32 kbit/s", ffmpeg: aac("32k") },
    { say: "AAC at 16 kbit/s", ffmpeg: aac("16k") },
];

const powerOf = (samples: Float32Array): number =>
    samples.reduce((sum, value) => sum + value * value, 0) / samples.length;

/** The damaged sound as a film that can be written. */
export function damagedFilm(
    { samples, spokenSec, seconds }: { samples: Float32Array; spokenSec: number; seconds: number },
    {
        damage: { room, under, ffmpeg },
        random,
        folder,
        name,
    }: { damage: SoundDamage; random: () => number; folder: string; name: string }
): ProofFilm {
    let sound = room ? inRoom(samples, room, random) : samples;

    if (under) {
        const bed = under.make(seconds, random);
        // The power of the voice while it speaks: pauses would make the same noise look louder.
        const voice = (powerOf(sound) * seconds) / spokenSec;
        const gain = Math.sqrt(voice / powerOf(bed) / 10 ** (under.db / 10));
        sound = sound.map((value, i) => value + gain * bed[i]);
    }

    const top = sound.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const bytes = wavOfPcm16(pcm16([top > 1 ? sound.map((value) => value / top) : sound]), MADE_RATE);
    return {
        key: filmKey(bytes, ...(ffmpeg ? [...ffmpeg.args, ffmpeg.extension] : [])),
        async make() {
            const plain = join(folder, `${name}.wav`);
            await Bun.write(plain, bytes);

            if (!ffmpeg) {
                return plain;
            }

            const path = join(folder, `${name}-out.${ffmpeg.extension}`);
            await runVideoCommand({ command: ffmpegCommand(["-y", "-i", plain, ...ffmpeg.args, path]) });
            return path;
        },
    };
}
