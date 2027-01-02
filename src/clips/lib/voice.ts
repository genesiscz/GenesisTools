import { existsSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { onClip } from "./clip-line";
import { type FactOf, type FactsFile, factsOf, readSavedFacts, saveFacts, startOf } from "./facts";
import { holesStamp } from "./movie-holes";
import { hasOtherSeconds, movieMark } from "./movie-mark";
import { assertRan, type NativeScan, type NativeScanInput, runNativeScan } from "./native-scan";

export const VOICE_SENSOR = { id: "voice", version: 1 } as const;

/** The classifier calls a game or a room "music" with less than this now and then. */
const SURE_MUSIC = 0.5;
const MIN_MUSIC_SEC = 3;

/** The sound of the clip with the voice alone, a file beside the movie. The movie keeps its own sound. */
export function voicePathFor(movie: string): string {
    return join(dirname(movie), `${basename(movie, extname(movie))}.voice.m4a`);
}

/** Where music sounds in the clip, sure enough to speak of it. */
export function musicSpans(facts: FactsFile): FactOf<"sound">[] {
    return factsOf(facts, "sound").filter((fact) => fact.label === "music" && fact.score >= SURE_MUSIC);
}

/** A song is heard clearly or for long. A sting, a menu or a win tune of a game is neither. */
const SONG_SCORE = 0.7;
const SONG_SEC = 12;

/** What to say when the music may be a sound of the game. A guess from length and clearness only, and it says so. */
export function gameSoundHint(
    facts: FactsFile,
    { least = SURE_MUSIC, pieces }: { least?: number; pieces?: ReadonlyArray<{ fromSec: number; toSec: number }> } = {}
): string {
    const sounds = factsOf(facts, "sound").filter((fact) => fact.label === "music" && fact.score >= least);
    const isWeakAndShort =
        sounds.length > 0 &&
        sounds.every(({ score }) => score < SONG_SCORE) &&
        (pieces ?? sounds).every(({ fromSec, toSec }) => toSec - fromSec <= SONG_SEC);
    return isWeakAndShort
        ? " It may be a short sound of the game and no song: each piece is short and only half clear. This is a weak guess, so listen."
        : "";
}

export const secondsOf = (spans: ReadonlyArray<{ fromSec: number; toSec: number }>) =>
    spans.reduce((sum, span) => sum + span.toSec - span.fromSec, 0);

/** Nobody needs longer for a word of these letters. */
const WORD_SEC = { base: 0.25, perLetter: 0.07 };

/** Captions let a word last until the next one starts, so a pause after it is hidden in it. This is where it ends. */
export function spokenUntil(word: Pick<FactOf<"word">, "fromSec" | "toSec">, letters: number): number {
    return Math.min(word.toSec, word.fromSec + WORD_SEC.base + WORD_SEC.perLetter * letters);
}

/** Whether the voice alone is worth a file: only a clip with music needs it. */
export function hasMusic(facts: FactsFile): boolean {
    return secondsOf(musicSpans(facts)) >= MIN_MUSIC_SEC;
}

const madeOf = (facts: FactsFile | undefined) => facts?.sensors.find((done) => done.id === VOICE_SENSOR.id);

/** Whether the voice beside the movie has its words at the seconds of the movie. */
export function hasVoice(facts: FactsFile): boolean {
    const made = madeOf(facts);
    return made !== undefined && made.input === holesStamp(facts.movie);
}

/**
 * True for a voice that was made before anybody knew the holes of the movie, or before the movie was loaded again: its
 * words come at other seconds.
 */
export function isVoiceOutdated(movie: string): boolean {
    const facts = readSavedFacts(movie);
    return madeOf(facts) !== undefined && facts !== undefined && !hasVoice(facts);
}

/** Makes the voice again when the edit plays it and its words come at the wrong seconds. */
export async function renewVoice(project: EditProject, signal?: AbortSignal): Promise<void> {
    const movie = project.source.video;
    const name = basename(voicePathFor(movie));
    const isPlayed = project.audio.lanes?.some(({ file }) => file && basename(file) === name) ?? false;
    const facts = isPlayed && isVoiceOutdated(movie) ? readSavedFacts(movie) : undefined;

    if (!facts) {
        return;
    }

    const mark = movieMark(movie);
    const voice = await makeVoice(facts, { maxLoad: 100, signal });

    try {
        await onClip(movie, async () => {
            // A clip that got longer meanwhile keeps its own voice, which moved with it.
            if (!(await hasOtherSeconds(movie, { mark, durationSec: facts.durationSec }, signal))) {
                voice.place();
                const now = readSavedFacts(movie) ?? facts;
                saveFacts(withVoice(now, voice.facts));
            }
        });
    } finally {
        voice.drop();
    }
}

/** The facts of now with the voice of another reading of them; what came in meanwhile stays. */
function withVoice(now: FactsFile, made: FactsFile): FactsFile {
    const isVoice = (item: { id?: string; kind?: string }) => item.id === VOICE_SENSOR.id || item.kind === "voice";
    return {
        ...now,
        sensors: [...now.sensors.filter((done) => !isVoice(done)), ...made.sensors.filter(isVoice)],
        facts: [...now.facts.filter((fact) => !isVoice(fact)), ...made.facts.filter(isVoice)].sort(
            (a, b) => startOf(a) - startOf(b)
        ),
    };
}

/**
 * Makes the voice and answers the facts with what it measured before and after. The file stands beside the clip only
 * after `place`, and `drop` removes what was not placed.
 */
export async function makeVoice(
    facts: FactsFile,
    options: Pick<NativeScanInput, "maxLoad" | "signal">
): Promise<{ facts: FactsFile; native: NativeScan["stats"]; place: () => void; drop: () => void }> {
    const input = holesStamp(facts.movie);
    const path = voicePathFor(facts.movie);
    const fresh = join(dirname(path), `new.${basename(path)}`);
    const scan = await runNativeScan({
        ...options,
        movie: facts.movie,
        sensors: ["voice"],
        webcamBox: null,
        voice: fresh,
    });
    assertRan(scan, "voice", "The voice without the music");
    return {
        native: scan.stats,
        place: () => {
            if (existsSync(fresh)) {
                renameSync(fresh, path);
            }
        },
        drop: () => rmSync(fresh, { force: true }),
        facts: {
            ...facts,
            sensors: [
                ...facts.sensors.filter((done) => done.id !== VOICE_SENSOR.id),
                input ? { ...VOICE_SENSOR, input } : VOICE_SENSOR,
            ],
            facts: [...facts.facts.filter((fact) => fact.kind !== "voice"), ...scan.facts].sort(
                (a, b) => startOf(a) - startOf(b)
            ),
        },
    };
}
