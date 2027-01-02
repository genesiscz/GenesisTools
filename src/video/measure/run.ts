import { speakersOfWords } from "@genesiscz/utils/ai/transcription/word-speakers";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ProgressListener } from "@genesiscz/utils/progress";
import type { Channel, SensorId, Subject } from "@genesiscz/utils/video/measure/channel";
import type { Detector, SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { gateOf, type MovieFacts } from "@genesiscz/utils/video/measure/gate";
import type { Length } from "@genesiscz/utils/video/measure/length";
import { type Ran, type ReadingsFile, runDetectors } from "@genesiscz/utils/video/measure/run";
import { heightOf } from "@genesiscz/utils/video/measure/thing";
import { facesOfVoices } from "@genesiscz/utils/video/measure/who";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { type FilmChoices, filmOf } from "./film";
import { saveFilm } from "./film-file";
import { readoutCommand } from "./name";
import { needFaces, sensorsFor } from "./needs";
import { NO_NEED, readMovie } from "./preflight";
import { RECIPES } from "./recipes";
import { SENSORS } from "./sensors";
import { lookForFaces } from "./sensors/face";
import { SENSOR_WORK, type Sensed, type Sensor, type SensorAsk } from "./sensors/types";
import { transcriptOf } from "./sensors/words";
import {
    type Analysis,
    analysisDir,
    loadAnalysis,
    loadPass,
    loadReadings,
    passKey,
    passPath,
    saveAnalysis,
    savePass,
    saveReadings,
    saveSpeed,
} from "./store";

/** A sensor that has its own judgement about the load of the Mac waits above this. */
const MAX_LOAD = 12;
/** A line drawn by hand has each end right to about this many pixels. */
const HAND_END_PIXELS = 2;

export interface Pass {
    sensor: SensorId;
    /** saved: an earlier run made it, and nothing was started now. */
    answer: "ran" | "saved" | "not ready" | "failed";
    because?: string;
    command?: string;
}

export interface RunOptions {
    onProgress?: ProgressListener;
    signal?: AbortSignal;
    sensors?: Record<SensorId, Sensor>;
    detectors?: readonly Detector[];
    look?: typeof readMovie;
    faces?: typeof lookForFaces;
}

export interface Analysed {
    readings: ReadingsFile;
    passes: readonly Pass[];
}

export function askOf(analysis: Analysis): SensorAsk {
    return {
        range: analysis.range,
        points: analysis.points,
        area: analysis.area,
        speakers: analysis.speakers,
        wordsFile: transcriptOf(analysis.movie.path, analysis.wordsFile),
    };
}

function savedPass(path: string): Sensed | null {
    try {
        return loadPass(path);
    } catch (error) {
        logger.warn({ error, path }, "[measure] a saved pass cannot be read, so it counts as missing");
        return null;
    }
}

async function onePass(
    analysis: Analysis,
    sensor: Sensor,
    ask: SensorAsk,
    signal?: AbortSignal
): Promise<{ pass: Pass; sensed: Sensed | null }> {
    const movie = analysis.movie.path;
    const path = passPath(analysis.id, sensor.id, passKey(sensor, { mark: movieMark(movie) ?? "", ask }));
    const saved = savedPass(path);

    if (saved) {
        return { pass: { sensor: sensor.id, answer: "saved" }, sensed: saved };
    }

    const ready = await sensor.ready({ movie, ask });

    if (!ready.ready) {
        const { because, command } = ready;
        return { pass: { sensor: sensor.id, answer: "not ready", because, command }, sensed: null };
    }

    const started = performance.now();

    try {
        logger.debug({ sensor: sensor.id, movie, range: ask.range }, "[measure] a pass starts");
        const sensed = await sensor.run({ movie, ask, maxLoad: MAX_LOAD, signal });
        savePass(path, sensor, sensed);
        const minutes = (ask.range.toSec - ask.range.fromSec) / 60;
        saveSpeed(sensor.id, (performance.now() - started) / 1000 / minutes);
        return { pass: { sensor: sensor.id, answer: "ran" }, sensed };
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, sensor: sensor.id, movie }, "[measure] a pass failed; its channels stay missing");
        const because = error instanceof Error ? error.message : String(error);
        return { pass: { sensor: sensor.id, answer: "failed", because }, sensed: null };
    }
}

/** Runs these passes or takes the saved ones. One that cannot run says why and stops nothing else. */
export async function sense(
    analysis: Analysis,
    ids: readonly SensorId[],
    { onProgress, signal, sensors = SENSORS }: RunOptions = {}
): Promise<{ passes: Pass[]; sensed: Sensed[] }> {
    const ask = askOf(analysis);
    const passes: Pass[] = [];
    const sensed: Sensed[] = [];

    for (const [index, id] of ids.entries()) {
        signal?.throwIfAborted();
        onProgress?.({ message: SENSOR_WORK[id], done: index, total: ids.length });
        const answer = await onePass(analysis, sensors[id], ask, signal);
        passes.push(answer.pass);

        if (answer.sensed) {
            sensed.push(answer.sensed);
        }
    }

    return { passes, sensed };
}

function lengthOfAnalysis({ lengths }: Analysis): Length | null {
    const drawn = lengths[0];

    if (!drawn) {
        return null;
    }

    const [x1, y1, x2, y2] = drawn.line;
    return {
        pixels: Math.hypot(x2 - x1, y2 - y1),
        pixelsError: HAND_END_PIXELS * Math.SQRT2,
        metres: drawn.metres,
        metresError: drawn.metresError,
        source: drawn.source,
    };
}

/** Which face belongs to which voice: what a person said, else what the mouths and the level say. */
function facesOf(analysis: Analysis, channels: readonly Channel[], turns: readonly Turn[] | null) {
    const faceOf: Record<string, Subject> = {};
    const level = channels.find((channel) => channel.name === "sound.level");

    if (level && turns) {
        const mouths = channels.filter((channel) => channel.name === "face.mouth");

        for (const { speaker, face } of facesOfVoices(mouths, level, turns)) {
            if (face) {
                faceOf[speaker] = face;
            }
        }
    }

    for (const [speaker, { face }] of Object.entries(analysis.people)) {
        if (face !== undefined) {
            faceOf[speaker] = `face:${face}`;
        }
    }

    return faceOf;
}

const thingsOf = ({ points }: Analysis): Subject[] =>
    points.filter(({ still }) => !still).map(({ name }): Subject => `thing:${name}`);

function subjectsOf(
    analysis: Analysis,
    channels: readonly Channel[],
    turns: readonly Turn[] | null,
    sound: boolean
): Subject[] {
    const subjects: Subject[] = [
        ...(turns ?? []).map(({ speaker }): Subject => `speaker:${speaker}`),
        ...channels.filter(({ of }) => of.startsWith("face:")).map(({ of }) => of),
        ...thingsOf(analysis),
        ...(sound ? (["sound"] as const) : []),
    ];
    return [...new Set(subjects)].filter(RECIPES[analysis.recipe].judges);
}

/** The heights of the followed things in metres, made from their points and a known length. */
function heightsOf(analysis: Analysis, channels: readonly Channel[], length: Length | null) {
    const heights: Channel[] = [];
    const absent: Record<string, string> = {};

    if (!length) {
        return { heights, absent };
    }

    const things = thingsOf(analysis);
    // The pass follows corners of the background that nobody named.
    const still = channels.filter(({ name, of }) => name === "point.x" && !things.includes(of)).map(({ of }) => of);

    for (const thing of things) {
        const height = heightOf(channels, { thing, still, length });

        if ("missing" in height) {
            absent[`thing.height/${thing}`] = height.missing;
        } else {
            heights.push(height);
        }
    }

    return { heights, absent };
}

/** The passes that the values of the last run came from. It starts nothing, and it needs no video. */
export function senseSaved(analysis: Analysis, { sensors = SENSORS }: Pick<RunOptions, "sensors"> = {}) {
    const used = loadReadings(analysis.id)?.passes;
    const named = { mark: analysis.movie.mark, ask: askOf(analysis) };
    const found = Object.values(sensors).map((sensor): { pass: Pass; sensed: Sensed | null } => {
        const key = used ? used[sensor.id] : passKey(sensor, named);
        const sensed = key === undefined ? null : savedPass(passPath(analysis.id, sensor.id, key));
        return {
            pass: sensed
                ? { sensor: sensor.id, answer: "saved" }
                : { sensor: sensor.id, answer: "not ready", because: "no pass is saved" },
            sensed,
        };
    });
    return { passes: found.map(({ pass }) => pass), sensed: found.flatMap(({ sensed }) => sensed ?? []) };
}

/** The cuts of the picture, when a pass read all of its pictures. */
function cutsOf(sensed: readonly Sensed[]): number[] | null {
    const clock = sensed.map((entry) => entry.clock).find((entry) => entry?.kind === "frames");
    return clock?.kind === "frames" ? clock.shots.slice(1).map(({ fromSec }) => fromSec) : null;
}

/** All that the passes read, as the detectors and the fairness check see it. */
export function evidenceOf(analysis: Analysis, sensed: readonly Sensed[]) {
    const channels = sensed.flatMap((entry) => entry.channels);
    const turns = sensed.find((entry) => entry.turns)?.turns ?? null;
    const heard: readonly SaidWord[] | null = sensed.find((entry) => entry.words)?.words ?? null;
    const words = heard && turns ? speakersOfWords(heard, turns) : heard;
    const length = lengthOfAnalysis(analysis);
    const { heights, absent } = heightsOf(analysis, channels, length);
    const evidence = gatherEvidence({
        channels: [...channels, ...heights],
        absent,
        words,
        turns,
        length,
        cuts: cutsOf(sensed),
        faceOf: facesOf(analysis, channels, turns),
        byHand: analysis.baselines,
    });
    return { channels, words, turns, evidence };
}

/** Makes the film of what was measured before. It starts no pass. */
export async function makeFilm(analysis: Analysis, choices: FilmChoices, options: RunOptions = {}) {
    const { signal, look = readMovie } = options;
    const readings = loadReadings(analysis.id);

    if (!readings || readings.readings.length === 0) {
        throw new Error(`Nothing was measured yet: ${readoutCommand("run")} ${analysis.id}`);
    }

    const unknown = choices.shown?.find((id) => !readings.readings.some((reading) => reading.id === id));

    if (unknown !== undefined) {
        throw new Error(`${analysis.id} has no reading ${unknown} (${readoutCommand("show")} ${analysis.id})`);
    }

    const movie = await look(analysis.movie.path, signal);
    const { sensed } = senseSaved(analysis, options);
    const { evidence } = evidenceOf(analysis, sensed);
    return saveFilm(analysisDir(analysis.id), filmOf({ movie, range: analysis.range, evidence, readings, choices }));
}

/** Senses what is missing, runs the detectors that the movie allows and writes readings.json. */
export async function analyse(analysis: Analysis, options: RunOptions = {}): Promise<Analysed> {
    const { signal, detectors = DETECTORS, look = readMovie, faces = lookForFaces } = options;
    const read = await look(analysis.movie.path, signal);
    const mark = movieMark(analysis.movie.path) ?? "";
    const chosen = detectors.filter((detector) => RECIPES[analysis.recipe].groups.includes(detector.group));
    const facts: MovieFacts = {
        fps: read.fps,
        evenSteps: read.evenSteps,
        sound: read.sound !== null,
        faces: needFaces(chosen) ? await faces(read.path, analysis.range, signal) : NO_NEED,
        speakers: analysis.speakers,
        words: transcriptOf(analysis.movie.path, analysis.wordsFile) !== null,
        length: analysis.lengths.length > 0,
    };
    const gates = chosen.map((detector) => ({ detector, gate: gateOf(detector, facts) }));
    const allowed = gates.filter(({ gate }) => gate.answer !== "no").map(({ detector }) => detector);
    const { passes, sensed } = await sense(analysis, sensorsFor(allowed), options);

    // A refused detector can still have a reason that a person can remove, such as a missing transcript.
    if (!facts.words && chosen.some(({ needs }) => Object.values(needs).some((need) => need.read === "words"))) {
        const answer = await (options.sensors ?? SENSORS).words.ready({
            movie: analysis.movie.path,
            ask: askOf(analysis),
        });

        if (!answer.ready && !passes.some((pass) => pass.sensor === "words")) {
            passes.push({ sensor: "words", answer: "not ready", because: answer.because, command: answer.command });
        }
    }

    const { channels, turns, evidence } = evidenceOf(analysis, sensed);
    const file = runDetectors(allowed, evidence, subjectsOf(analysis, channels, turns, facts.sound));
    const refused: Ran[] = gates
        .filter(({ gate }) => gate.answer === "no")
        .map(({ detector, gate }) => ({
            detector: detector.id,
            of: detector.about === "face" || detector.about === "thing" ? "picture" : "sound",
            answer: "missing",
            because: gate.because,
            windows: 0,
        }));
    const readings: ReadingsFile = { ...file, ran: [...file.ran, ...refused] };
    signal?.throwIfAborted();
    const used = passes.filter(({ answer }) => answer === "ran" || answer === "saved").map(({ sensor }) => sensor);
    const named = { mark, ask: askOf(analysis) };
    const sensors = options.sensors ?? SENSORS;
    saveReadings(analysis.id, readings, Object.fromEntries(used.map((id) => [id, passKey(sensors[id], named)])));
    // A name that a person gave while it ran stays.
    const kept = loadAnalysis(analysis.id) ?? analysis;
    saveAnalysis({ ...kept, movie: { ...kept.movie, mark, durationSec: read.durationSec } });
    logger.debug(
        { id: analysis.id, readings: readings.readings.length, passes: SafeJSON.stringify(passes) },
        "[measure] the run is done"
    );
    return { readings, passes };
}
