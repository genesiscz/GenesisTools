import type { SpokenWord } from "@genesiscz/utils/ai/types";
import { hearWords, speechShape, WORD_TIMES_RATE } from "@genesiscz/utils/audio/word-times";
import { parseLoudness } from "@genesiscz/utils/music/measure";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { wordSpans } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { samplesOf } from "../word-sound";
import { whole } from "./encode";
import { FPS, type PlacedScene } from "./layout";
import { spokenForm } from "./spoken";
import type { StudioScene } from "./types";

const RATE = 48_000;
const LISTEN_RATE = WORD_TIMES_RATE;
/** Written as they are spoken, so each word is found in the sound by its letters. It stays a guess, and a good one. */
const WRITTEN_AS_SPOKEN = /^(cs|sk)/;
/** What is quieter than this, against the loudest moment of the sentence, is no voice. */
const SILENT_SHARE = 0.012;
/** A breath stays on both sides, so that no first or last letter is cut. */
const KEEP_SEC = 0.04;
/** The usual level of a short video. */
const LOUDNESS = { lufs: -15, peakDb: -1.5 };

/** The sound of one sentence: the stretch of its file where somebody speaks, and its words on the clock of that stretch. */
export interface SceneSound {
    path: string;
    fromSec: number;
    seconds: number;
    words: SpokenWord[];
    /** The engine named the time of every word. */
    exact: boolean;
}

export function voicedStretch(samples: Float32Array, rate: number): { fromSec: number; toSec: number } {
    const loudest = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const speaks = (value: number) => Math.abs(value) > loudest * SILENT_SHARE;
    const first = samples.findIndex(speaks);
    const last = samples.findLastIndex(speaks);

    if (loudest === 0 || first < 0) {
        throw new Error("Nobody speaks in this sound");
    }

    return {
        fromSec: Math.max(0, first / rate - KEEP_SEC),
        toSec: Math.min(samples.length / rate, last / rate + KEEP_SEC),
    };
}

/** Guessed times of what is spoken. Where the letters say how a word sounds, the sound itself makes the guess good. */
function guessedWords(text: string, voice: Float32Array, language: string): SpokenWord[] {
    const spread = wordSpans({ text, start: 0, end: voice.length / LISTEN_RATE });

    if (!WRITTEN_AS_SPOKEN.test(language)) {
        return spread;
    }

    const rough = spread.map(({ word, start, end }) => ({ text: word, fromSec: start, toSec: end, estimated: true }));
    const heard = hearWords(speechShape(voice), rough, 0);
    return spread.map((word, index) => ({
        ...word,
        start: heard?.[index]?.fromSec ?? word.start,
        end: heard?.[index]?.toSec ?? word.end,
    }));
}

export async function sceneSound({
    scene,
    language,
    path,
    words,
    signal,
}: {
    scene: StudioScene;
    language: string;
    path: string;
    words: readonly SpokenWord[] | null;
    signal?: AbortSignal;
}): Promise<SceneSound> {
    const samples = await samplesOf(path, signal);
    const { fromSec, toSec } = voicedStretch(samples, LISTEN_RATE);
    const seconds = toSec - fromSec;
    // An engine can name a first word that is over before anybody hears the voice.
    const within = (at: number) => Math.min(seconds, Math.max(0, at - fromSec));
    const exact = words !== null && words.length > 0 && words.every((word) => !word.estimated);
    const heard = exact
        ? words.map(({ word, start, end }) => ({ word, start: within(start), end: within(end) }))
        : guessedWords(
              spokenForm(scene),
              samples.slice(Math.round(fromSec * LISTEN_RATE), Math.round(toSec * LISTEN_RATE)),
              language
          );
    return { path, fromSec, seconds, words: heard, exact };
}

/** All sentences on one track, each at its place, at the level of a short video. The length is exact to a frame. */
export function mixSounds({
    sounds,
    placed,
    path,
    signal,
}: {
    sounds: readonly SceneSound[];
    placed: readonly PlacedScene[];
    path: string;
    signal?: AbortSignal;
}): Promise<string> {
    const inputs = sounds.flatMap((sound) => [
        "-ss",
        sound.fromSec.toFixed(4),
        "-t",
        sound.seconds.toFixed(4),
        "-i",
        sound.path,
    ]);
    const pieces = placed.map(({ fromUs, toUs }, index) => {
        const samples = Math.round(((toUs - fromUs) * FPS) / 1e6) * (RATE / FPS);
        return `[${index}:a]aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=mono,afade=t=in:d=0.01,apad,atrim=end_sample=${samples},asetpts=N/SR/TB[s${index}]`;
    });
    const line = `${pieces.join(";")};${placed.map((_, index) => `[s${index}]`).join("")}concat=n=${placed.length}:v=0:a=1`;
    const base = ["ffmpeg", "-nostdin", "-hide_banner", "-y", ...inputs];
    return whole(path, async (part) => {
        const listened = await boundedCommand({
            command: [
                ...base,
                "-filter_complex",
                `${line},loudnorm=print_format=json[out]`,
                "-map",
                "[out]",
                "-f",
                "null",
                "-",
            ],
            signal,
            timeoutMs: 120_000,
        });

        if (listened.status !== 0) {
            throw new Error(`The voices could not be joined: ${listened.stderr.slice(-600)}`);
        }

        const gain = LOUDNESS.lufs - parseLoudness(listened.stderr).lufs;
        const limit = `volume=${gain.toFixed(2)}dB,alimiter=limit=${(10 ** (LOUDNESS.peakDb / 20)).toFixed(4)}:level=0:latency=1`;
        await runVideoCommand({
            command: [
                ...base,
                "-filter_complex",
                `${line},${limit},aformat=sample_fmts=s16:channel_layouts=stereo[out]`,
                "-map",
                "[out]",
                "-ar",
                String(RATE),
                "-c:a",
                "pcm_s16le",
                part,
            ],
            signal,
        });
    });
}
