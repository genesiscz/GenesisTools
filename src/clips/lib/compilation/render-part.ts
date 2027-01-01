import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { exportAnswerSchema, exportArgv, type FaceRun, faceAnswer } from "@app/recorder/lib/library";
import { logger } from "@genesiscz/utils/logger";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { type FrameFormat, formatNamed } from "@genesiscz/utils/recording-editor/formats";
import {
    type EditProject,
    projectPathFor,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { evenSound } from "../export-loudness";
import { drawMovie } from "../studio/encode";
import { cardPainter } from "./card-picture";
import type { Card } from "./cards";
import { type PartFile, partPath, posterPath, readPart, savePart } from "./part-files";
import type { PartPlan } from "./parts";
import { frameOf } from "./top-write";
import type { Quality } from "./types";

export type RenderMovie = (argv: string[], signal: AbortSignal) => Promise<FaceRun>;

/** Which parts are made at this moment and which ones could not be made, for the board. */
const states = new Map<string, "working" | "failed">();
const nameOf = (id: string, quality: Quality, key: string) => `${id} ${quality} ${key}`;
export const partState = (id: string, quality: Quality, key: string) => states.get(nameOf(id, quality, key));

/** So many pictures the file really has, and whether it has a sound. */
async function readStreams(path: string, signal: AbortSignal): Promise<Pick<PartFile, "frames" | "hasSound">> {
    const text = await runVideoCommand({
        command: [
            ...["ffprobe", "-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets"],
            ...["-of", "csv=p=0", path],
        ],
        signal,
    });
    const streams = text.split("\n").map((line) => line.split(","));
    const frames = Number(streams.find(([kind]) => kind === "video")?.[1]);

    if (!(frames > 0)) {
        throw new Error(`${path} has no picture`);
    }

    return { frames, hasSound: streams.some(([kind]) => kind === "audio") };
}

/**
 * Makes a rendered file one that can be joined without a new encoding of its picture. Both faults are silent: the joined
 * movie has the right length and the right number of pictures, and they stand at the wrong time.
 * - AAC starts with some samples of silence before second 0. ffmpeg moves the picture of a joined movie back by them,
 *   which puts it 21 ms behind its sound (measured on 2026-12-28). Lossless sound has none, and it is encoded once less.
 * - The renderer counts the time in the steps of the source (1/19200 s, 1/90000 s), and ffmpeg reads the numbers of every
 *   part with the steps of the first one. So all parts count in the same steps.
 */
async function forJoin(path: string, fps: number, signal: AbortSignal): Promise<void> {
    const made = path.replace(/\.mp4$/u, ".for-join.mp4");
    const clock = ["-video_track_timescale", String(fps * 1000)];
    const copy = [
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "copy",
        ...clock,
        "-c:a",
        "alac",
        "-movflags",
        "+faststart",
        made,
    ];
    await runVideoCommand({ command: ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, ...copy], signal });
    renameSync(made, path);
}

/** A picture for the board. Without it the board shows the one of the clip, so a fault here stops nothing. */
async function drawPoster({
    path,
    poster,
    atSec,
    signal,
}: {
    path: string;
    poster: string;
    atSec: number;
    signal: AbortSignal;
}) {
    try {
        const cut = ["-ss", atSec.toFixed(2), "-i", path, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", poster];
        await runVideoCommand({ command: ["ffmpeg", "-v", "error", "-nostdin", "-y", ...cut], signal });
    } catch (error) {
        signal.throwIfAborted();
        logger.warn({ error, path }, "[clips] no picture of a rendered clip");
    }
}

/** Renders an edit beside its place and gives the whole file its name, so a stopped one never looks finished. */
export async function renderEdit({
    edit,
    path,
    size,
    fps,
    render,
    signal,
    finish,
}: {
    /** The path of an edit file. */
    edit: string;
    path: string;
    size: { width: number; height: number };
    fps: number;
    render: RenderMovie;
    signal: AbortSignal;
    /** Works on the whole new file before it gets its name. */
    finish?(part: string): Promise<void>;
}): Promise<void> {
    const dir = dirname(path);
    const part = join(dir, `.${basename(path, ".mp4")}.part-${randomUUID().slice(0, 8)}.mp4`);
    mkdirSync(dir, { recursive: true });

    try {
        const run = await render(exportArgv(edit, part, { ...size, fps }), signal);
        const answer = faceAnswer(run, exportAnswerSchema, "export");

        if (!answer.ok) {
            throw new Error(answer.error ?? "the export failed");
        }

        await finish?.(part);
        signal.throwIfAborted();
        renameSync(part, path);
    } finally {
        // The renderer leaves its own files beside the output when it is ended.
        for (const name of readdirSync(dir).filter((item) => item.startsWith(basename(part, ".mp4")))) {
            unlinkSync(join(dir, name));
        }
    }
}

/**
 * The edit that shows a card. It goes through the renderer as the clips do, because parts that are joined without a new
 * encoding have to come from one encoder.
 */
async function editOfCard({
    card,
    format,
    movie,
    signal,
}: {
    card: Card;
    format: FrameFormat;
    /** Where the drawn movie goes. */
    movie: string;
    signal: AbortSignal;
}): Promise<EditProject> {
    const { full: size, fps } = format;
    const frames = Math.round(card.seconds * fps);
    await drawMovie({ path: movie, frames, paint: await cardPainter(card, size), size, fps, signal });
    return {
        ...wholeProject({ video: movie, durationUs: Math.round((frames / fps) * 1e6), ...size }),
        frame: frameOf(format),
    };
}

/** The rendered part of an entry. One that is there is only marked as used. */
export async function makePart({
    id,
    quality,
    format: formatId,
    lufs,
    plan,
    render,
    signal,
}: {
    id: string;
    quality: Quality;
    format: string;
    lufs: number;
    plan: PartPlan;
    render: RenderMovie;
    signal: AbortSignal;
}): Promise<{ part: PartFile; isNew: boolean }> {
    const { edit: ofClip, key, card } = plan;
    const path = partPath(id, quality, key);
    const saved = readPart(id, quality, key);

    if (saved) {
        const now = new Date();
        utimesSync(`${path}.json`, now, now);
        return { part: saved, isNew: false };
    }

    if (!ofClip && !card) {
        throw new Error(`${plan.title}: ${plan.gone}`);
    }

    const format = formatNamed(formatId);
    const name = nameOf(id, quality, key);
    const editPath = projectPathFor(path);
    const drawing = path.replace(/\.mp4$/u, ".card.mov");
    states.set(name, "working");

    try {
        const part = await heavyTurn(
            card ? "Clips draws a card of a video" : "Clips renders a clip of a video",
            async () => {
                const edit = card ? await editOfCard({ card, format, movie: drawing, signal }) : ofClip;

                if (!edit) {
                    throw new Error(`${plan.title}: ${plan.gone}`);
                }

                writeProject(editPath, edit);
                let sound = { from: null as number | null, to: null as number | null };
                await renderEdit({
                    ...{ edit: editPath, path, size: format[quality], fps: format.fps, render, signal },
                    finish: async (file) => {
                        if (!card) {
                            const { from, to } = await evenSound({ movie: file, kept: null, aim: lufs, signal });
                            sound = { from, to };
                        }

                        await forJoin(file, format.fps, signal);
                    },
                });
                const { frames, hasSound } = await readStreams(path, signal);
                const atSec = frames / format.fps / 3;
                await drawPoster({ path, poster: posterPath(id, quality, key), atSec, signal });
                return savePart(id, quality, key, {
                    frames,
                    hasSound,
                    seconds: frames / format.fps,
                    lufs: sound,
                });
            },
            { signal }
        );
        states.delete(name);
        return { part, isNew: true };
    } catch (error) {
        if (signal.aborted) {
            states.delete(name);
        } else {
            states.set(name, "failed");
        }

        throw error;
    } finally {
        for (const scratch of [editPath, drawing]) {
            if (existsSync(scratch)) {
                unlinkSync(scratch);
            }
        }
    }
}
