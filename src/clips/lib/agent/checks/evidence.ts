import { existsSync, unlinkSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { shownBox } from "@genesiscz/utils/recording-editor/check";
import { missingLayers } from "@genesiscz/utils/recording-editor/layer-files";
import type { MediaLayer } from "@genesiscz/utils/recording-editor/layers";
import { canvasShape, type EditProject, type EditTextNote } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { Clip } from "../../clip";
import type { MovieLost } from "../../clip-card";
import { openClip } from "../../clip-state";
import { whyKept } from "../../export-loudness";
import { type Box, boxSchema, type FactsFile, readFacts } from "../../facts";
import { readJsonFile, writeJsonFile } from "../../json-file";
import { movieLoudness, soundLevels } from "../../loudness";
import { readLost } from "../../movie-back";
import { runNativeScan } from "../../native-scan";
import { type Proposal, readProposals } from "../../proposals";
import { exportLoudness } from "../../settings";
import type { PlayedRange } from "../clock";
import { eachFrame } from "../frames";
import { pausesOf } from "../layouts";
import { facesPathOf, type Proof, proofOf } from "../proof";
import { type SpokenLine, spokenLines } from "../spoken";

const { log } = logger.scoped("clips-check");

/** The size that the checks look at: twice as fine as needed to see an edge, small enough for a whole clip in memory. */
export const LOOK = { width: 180, height: 320, fps: 4 };
export const SOURCE_LOOK = { width: 160, height: 90 };
type Size = typeof SOURCE_LOOK;
export const SOUND_STEP_SEC = 0.25;
/** The scan that reads the finished picture leaves room for the person at the Mac. */
const SCAN_LOAD = 60;
const FACES_PER_SEC = 2;
/** How many frames of a second the app's face sensor looks at. */
const SENSOR_FPS = 5;

/** The brightness of each point of one frame, 0..255. */
export interface Grey {
    /** Seconds of the result. */
    atSec: number;
    light: Uint8Array;
}

/** A text of the edit with the place of its letters in the finished picture. */
export interface DrawnText {
    note: EditTextNote;
    box: Box;
}

/** A face that was found in the finished picture, by its own second. */
const facesSchema = z.array(z.object({ atSec: z.number(), box: boxSchema }));
export type Face = z.infer<typeof facesSchema>[number];

export interface Ends {
    start: readonly Grey[];
    end: readonly Grey[];
    stepSec: number;
}

/** Everything the rules look at. It is read once, and no rule opens a file. */
export interface Evidence {
    clip: Clip;
    project: EditProject;
    proof: Proof;
    /** What the sensors found in the source; null for a clip that nobody scanned. */
    facts: FactsFile | null;
    proposals: readonly Proposal[];
    /** Where the game is on pause, in seconds of the clip. */
    pauses: readonly PlayedRange[];
    lines: readonly SpokenLine[] | null;
    texts: readonly DrawnText[];
    frames: readonly Grey[];
    /** How much each source frame differs from the one before it, by the frames of the result. */
    sourceChange: readonly number[];
    /** Every frame of the source at the start and at the end of what plays. */
    ends: Ends;
    /** Null when the app could not read the finished picture; then the rules that need it say nothing. */
    faces: readonly Face[] | null;
    levels: readonly number[];
    loudness: { lufs: number; peakDb: number } | null;
    /** The export brings the clip to the loudness of the apps by itself. */
    exportEvens: boolean;
    /** The parts that the clip's movie lost; null when it is whole. */
    lost: MovieLost | null;
    /** The pictures and films over the clip whose file is gone. */
    gone: readonly MediaLayer[];
}

function greyOf(data: Uint8Array): Uint8Array {
    const light = new Uint8Array(data.length / 3);

    for (let index = 0; index < light.length; index++) {
        const at = index * 3;
        light[index] = (data[at] * 77 + data[at + 1] * 150 + data[at + 2] * 29) >> 8;
    }

    return light;
}

/** Mean difference of two frames, 0..255. */
export function changeOf(a: Uint8Array, b: Uint8Array): number {
    let sum = 0;

    for (let index = 0; index < a.length; index++) {
        sum += Math.abs(a[index] - b[index]);
    }

    return sum / a.length;
}

async function greysOf(
    movie: string,
    { signal, fps = LOOK.fps, ...size }: Size & { fps?: number; part?: PlayedRange; signal?: AbortSignal }
): Promise<Grey[]> {
    const frames: Grey[] = [];
    await eachFrame({
        movie,
        fps,
        ...size,
        signal,
        each: ({ atSec, data }) => {
            frames.push({ atSec, light: greyOf(data) });
        },
    });
    return frames;
}

/** How much the source moves at each of its quarter seconds. */
async function changesOf(movie: string, signal?: AbortSignal): Promise<number[]> {
    const frames = await greysOf(movie, { ...SOURCE_LOOK, signal });
    return frames.map((frame, index) => (index === 0 ? 0 : changeOf(frames[index - 1].light, frame.light)));
}

/** A stray picture is short: a longer one is a scene that somebody left in. */
const END_SEC = 0.8;
const END_FPS = 30;

async function endsOf(movie: string, { clips }: EditProject, signal?: AbortSignal): Promise<Ends> {
    const [first] = clips;
    const last = clips.at(-1);
    const read = (fromSec: number, toSec: number) =>
        greysOf(movie, { ...SOURCE_LOOK, fps: END_FPS, part: { fromSec, toSec }, signal });
    const [start, end] =
        first && last
            ? await Promise.all([
                  read(first.fromUs / 1e6, Math.min(first.toUs / 1e6, first.fromUs / 1e6 + END_SEC)),
                  read(Math.max(last.fromUs / 1e6, last.toUs / 1e6 - END_SEC), last.toUs / 1e6),
              ])
            : [[], []];
    return { start, end, stepSec: 1 / END_FPS };
}

export function drawnTexts(project: EditProject): DrawnText[] {
    const canvas = canvasShape(project);
    return (project.texts ?? []).flatMap((note) => {
        // With its look, which can make it much larger than its own size says.
        const box = shownBox(note, canvas, project.looks);
        return box
            ? [
                  {
                      note,
                      box: {
                          x: box.left / canvas.width,
                          y: box.top / canvas.height,
                          width: (box.right - box.left) / canvas.width,
                          height: (box.bottom - box.top) / canvas.height,
                      },
                  },
              ]
            : [];
    });
}

/**
 * Where faces stand in the finished picture, twice a second. The app's sensor reads five frames of each second, so it
 * gets a short movie of just the wanted frames: a clip of 40 s is then read like one of 16 s.
 */
async function readFaces(movie: string, signal?: AbortSignal): Promise<Face[] | null> {
    // A proof never changes, so what was read in it once stays true.
    const saved = facesPathOf(movie);
    const known = readJsonFile(saved, facesSchema);

    if (known) {
        return known;
    }

    const digest = movie.replace(/\.mp4$/, ".faces.mov");

    try {
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -i".split(" "),
                movie,
                ...["-vf", `fps=${FACES_PER_SEC},setpts=N/(${SENSOR_FPS}*TB)`, "-r", String(SENSOR_FPS)],
                ..."-an -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p".split(" "),
                digest,
            ],
            signal,
        });
        const scan = await runNativeScan({
            movie: digest,
            sensors: ["head"],
            webcamBox: null,
            maxLoad: SCAN_LOAD,
            signal,
        });
        const faces = scan.facts.flatMap((fact) =>
            fact.kind === "head" || fact.kind === "other-face"
                ? [{ atSec: (fact.atSec * SENSOR_FPS) / FACES_PER_SEC, box: fact.box }]
                : []
        );
        return writeJsonFile(saved, facesSchema, faces);
    } catch (error) {
        signal?.throwIfAborted();
        log.warn(
            { error, movie },
            "no face was read in the finished picture, so the checks that need one are left out"
        );
        return null;
    } finally {
        if (existsSync(digest)) {
            unlinkSync(digest);
        }
    }
}

export async function gatherEvidence({
    clip,
    project,
    signal,
}: {
    clip: Clip;
    project: EditProject;
    signal?: AbortSignal;
}): Promise<Evidence> {
    const proof = await proofOf({ clip, project, signal });
    const [frames, sourceChange, levels, loudness, ends] = await Promise.all([
        greysOf(proof.movie, { width: LOOK.width, height: LOOK.height, signal }),
        changesOf(clip.movie, signal),
        soundLevels({ path: proof.movie, windowSec: SOUND_STEP_SEC, signal }),
        movieLoudness(proof.movie, signal),
        endsOf(clip.movie, proof.project, signal),
    ]);
    const facts = readFacts(clip.movie) ?? null;
    return {
        clip,
        project: proof.project,
        proof,
        facts,
        proposals: readProposals(clip.movie)?.proposals ?? [],
        pauses: facts ? pausesOf(await openClip(clip.movie)) : [],
        lines: spokenLines(clip.movie, project),
        texts: drawnTexts(proof.project),
        frames,
        sourceChange,
        ends,
        faces: await readFaces(proof.movie, signal),
        levels,
        loudness,
        exportEvens: whyKept(clip, await exportLoudness()) === null,
        lost: await readLost(clip, signal),
        gone: missingLayers(project),
    };
}
