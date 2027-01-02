import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { median } from "@genesiscz/utils/math";
import type { SensorId, Span } from "@genesiscz/utils/video/measure/channel";
import type { Detector } from "@genesiscz/utils/video/measure/detector";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import { type FaceFacts, gateOf, type MovieFacts } from "@genesiscz/utils/video/measure/gate";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { readVideoPackets } from "@genesiscz/utils/video/quality";
import { readoutCommand } from "./name";
import { needFaces, sensorsFor } from "./needs";
import { RECIPES, type RecipeId } from "./recipes";
import { SENSORS } from "./sensors";
import { lookForFaces } from "./sensors/face";
import type { Sensor, SensorAsk } from "./sensors/types";
import { transcriptOf } from "./sensors/words";
import { LONGEST_WITHOUT_RANGE_SEC, listAnalyses, loadSpeeds, passKey, passPath } from "./store";

/** A step between two frames that is off by more than this share of the usual one is another step. */
const UNEVEN_SHARE = 0.05;
/** A time base of milliseconds rounds 33.4 ms to 33 and 34. */
const ROUNDING_SEC = 0.0015;
/** Fewer uneven steps than this are the ordinary faults of a file. */
const EVEN_SHARE = 0.01;

export interface MovieRead {
    path: string;
    durationSec: number;
    width: number;
    height: number;
    /** Frames a second, from the times of the frames in the file. */
    fps: number;
    evenSteps: boolean;
    sound: { codec: string; kbps: number | null } | null;
}

/** The times of all frames, as the packets give them: the order of decoding is not the order in time. */
export function frameRateOf(times: readonly number[]): { fps: number; evenSteps: boolean } {
    const sorted = [...times].sort((a, b) => a - b);
    const steps = sorted.slice(1).map((time, index) => time - sorted[index]);
    const lasts = (sorted.at(-1) ?? 0) - (sorted[0] ?? 0);
    const usual = median(steps) ?? 0;
    const off = steps.filter((step) => Math.abs(step - usual) > Math.max(ROUNDING_SEC, UNEVEN_SHARE * usual)).length;
    return { fps: lasts > 0 ? steps.length / lasts : 0, evenSteps: off <= EVEN_SHARE * steps.length };
}

export async function readMovie(movie: string, signal?: AbortSignal): Promise<MovieRead> {
    const path = resolve(movie);

    if (!existsSync(path)) {
        throw new Error(`There is no video at ${path}`);
    }

    const [info, media, packets] = await Promise.all([
        probeVideo({ input: path, signal, hdr: "allow" }),
        readMediaFacts({ input: path, signal }),
        readVideoPackets({ input: path, signal }),
    ]);
    const audio = media.streams.find((stream) => stream.type === "audio");
    return {
        path,
        durationSec: info.durationUs / 1_000_000,
        width: info.displayWidth,
        height: info.displayHeight,
        ...frameRateOf(packets.map((packet) => packet.ptsSec)),
        sound: audio
            ? { codec: audio.codec, kbps: audio.bitRate === undefined ? null : Math.round(audio.bitRate / 1000) }
            : null,
    };
}

/** Nothing that was asked for looks at a face. */
export const NO_NEED: FaceFacts = { notLooked: "nothing here reads a face" };

/** What only a person can say, in words for a window, and the command line that says it. */
export interface AskFirst {
    id: "speakers" | "words" | "length" | "range";
    says: string;
    command: string;
}

export interface Preflight {
    movie: MovieRead;
    range: Span;
    needsRange: boolean;
    faces: FaceFacts;
    can: ReadonlyArray<{ detector: string; title: string; answer: "yes" | "weak" | "no"; because: string }>;
    sensors: ReadonlyArray<{
        id: SensorId;
        seconds: number;
        measuredHere: boolean;
        saved: boolean;
        ready: boolean;
        because?: string;
        command?: string;
    }>;
    askFirst: readonly AskFirst[];
}

export interface PreflightOptions {
    range?: { fromSec?: number; toSec?: number };
    speakers?: number;
    words?: string;
    recipe?: RecipeId;
    signal?: AbortSignal;
    sensors?: Record<SensorId, Sensor>;
    detectors?: readonly Detector[];
    look?: typeof readMovie;
    faces?: typeof lookForFaces;
}

/** What can be measured in a movie, before any pass over it. It saves nothing. */
export async function preflight(
    movie: string,
    {
        range: asked,
        speakers,
        words,
        recipe,
        signal,
        sensors = SENSORS,
        detectors = DETECTORS,
        look = readMovie,
        faces: findFaces = lookForFaces,
    }: PreflightOptions = {}
): Promise<Preflight> {
    const read = await look(movie, signal);
    const known = listAnalyses().filter((entry) => entry.movie.path === read.path);
    const said = known[0];
    const range = {
        fromSec: asked?.fromSec ?? said?.range.fromSec ?? 0,
        toSec: Math.min(asked?.toSec ?? said?.range.toSec ?? read.durationSec, read.durationSec),
    };
    const ask: SensorAsk = {
        range,
        points: said?.points ?? [],
        area: said?.area ?? null,
        speakers: speakers ?? said?.speakers ?? null,
        wordsFile: transcriptOf(read.path, words ?? said?.wordsFile ?? null),
    };
    const kind = recipe ?? said?.recipe;
    const chosen = kind ? detectors.filter((detector) => RECIPES[kind].groups.includes(detector.group)) : detectors;
    const faces = needFaces(chosen) ? await findFaces(read.path, range, signal) : NO_NEED;
    const facts: MovieFacts = {
        fps: read.fps,
        evenSteps: read.evenSteps,
        sound: read.sound !== null,
        faces,
        speakers: ask.speakers,
        words: ask.wordsFile !== null,
        length: (said?.lengths.length ?? 0) > 0,
    };
    const can = chosen.map((detector) => ({
        detector: detector.id,
        title: detector.title,
        ...gateOf(detector, facts),
    }));
    const allowed = chosen.filter((_, index) => can[index].answer !== "no");
    const speeds = loadSpeeds();
    const mark = movieMark(read.path) ?? "";
    const needed = await Promise.all(
        sensorsFor(allowed).map(async (id) => {
            const sensor = sensors[id];
            const speed = speeds[id];
            const key = passKey(sensor, { mark, ask });
            const ready = await sensor.ready({ movie: read.path, ask });
            return {
                id,
                seconds: ((speed ?? sensor.guess).workPerMinute * (range.toSec - range.fromSec)) / 60,
                measuredHere: speed !== undefined,
                saved: known.some((entry) => Bun.file(passPath(entry.id, id, key)).size > 0),
                ...(ready.ready ? { ready: true } : { ready: false, because: ready.because, command: ready.command }),
            };
        })
    );

    const askFirst: AskFirst[] = [];
    const needs = chosen.flatMap((detector) => Object.values(detector.needs));

    if (ask.speakers === null && chosen.some((detector) => detector.about === "speaker")) {
        askFirst.push({ id: "speakers", says: "How many people speak?", command: "--speakers <n>" });
    }

    if (ask.wordsFile === null && needs.some((need) => need.read === "words")) {
        const answer = await sensors.words.ready({ movie: read.path, ask });

        if (!answer.ready) {
            askFirst.push({
                id: "words",
                says: "There is no transcript, and none is started from here.",
                command: answer.command,
            });
        }
    }

    if (!facts.length && needs.some((need) => need.read === "length")) {
        askFirst.push({
            id: "length",
            says: "How long is something in the picture that you know?",
            command: readoutCommand("length", "<video>"),
        });
    }

    const needsRange = range.toSec - range.fromSec > LONGEST_WITHOUT_RANGE_SEC && asked === undefined && !said;

    if (needsRange) {
        askFirst.push({
            id: "range",
            says: "The video is long. Which part of it?",
            command: readoutCommand("run", "<video>", "--from <sec>", "--to <sec>"),
        });
    }

    return { movie: read, range, needsRange, faces, can, sensors: needed, askFirst };
}
