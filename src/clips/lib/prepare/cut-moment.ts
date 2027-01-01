import { constants, copyFileSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { copyToMp4Command } from "@app/video/clips/files";
import { logger } from "@genesiscz/utils/logger";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { readCandidates } from "../candidates";
import { spokenWords } from "../captions";
import { type Clip, changeClip, saveClip } from "../clip";
import { clipIdFrom, cutCandidate, savedClip } from "../cut";
import { type Levels, type MomentRange, snapCut } from "../cut-edges";
import { soundLevels } from "../loudness";
import { clipDir, clipsDir } from "../paths";
import { vodSourceOf } from "../sites";
import { levelsOf } from "../snap-range";
import { downloadCaptions } from "../youtube";
import { clippedRange, loudestNear, momentRange } from "./range";
import type { PreparedClip, PreparedSource } from "./state";

/** Enough to judge a clip and to find its faces; the good quality is loaded for the clip that a person picks. */
export const DRAFT_QUALITY = "480p";
const AROUND = { beforeSec: 65, afterSec: 40 };
/** The sound around his seconds, so that a cut can move to a pause. */
const ROOM_SEC = 10;
const LEVEL_STEP_SEC = 0.1;
/** A file that is only this much longer than the wanted range stays whole. */
const SPARE_SEC = 1;

export interface CutMoment {
    clip: Clip;
    quality: "low" | "full";
    notes: string[];
}

function edgeNotes({ start, end }: MomentRange): string[] {
    const rough = [start === "rough" ? "start" : null, end === "rough" ? "end" : null].filter((side) => side !== null);
    return rough.length > 0 ? [`No sentence and no pause was near the ${rough.join(" and the ")} of the clip`] : [];
}

function rangeOf(
    { peakSec, clipped, story, around: wish }: PreparedClip,
    around: Omit<Parameters<typeof momentRange>[0], "peakSec" | "wish">
): MomentRange {
    if (story) {
        return snapCut({ ...story, ...around });
    }

    if (!clipped) {
        return momentRange({ peakSec: loudestNear(peakSec, around.levels), wish, ...around });
    }

    const before = peakSec - clipped.fromSec;
    const loud = loudestNear(peakSec, around.levels, { before, after: clipped.toSec - peakSec });
    return clippedRange({ clipped, peakSec: Math.min(peakSec, loud), ...around });
}

async function soundAround(
    { from }: PreparedSource,
    within: { fromSec: number; toSec: number },
    durationSec: number,
    signal?: AbortSignal
): Promise<Levels | null> {
    try {
        return await levelsOf({ url: from, source: vodSourceOf(from), ...within, durationSec, signal });
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, from }, "[clips] no sound to place a prepared cut by");
        return null;
    }
}

async function cutFromRecording(
    moment: PreparedClip,
    source: PreparedSource,
    signal?: AbortSignal
): Promise<CutMoment> {
    const durationSec = readCandidates(source.id)?.vod.durationSec;

    if (!durationSec) {
        throw new Error(`The moments of ${source.id} are gone; prepare it again`);
    }

    const { peakSec, around, story } = moment;
    const before = Math.max(AROUND.beforeSec, (around?.beforeSec ?? 0) + ROOM_SEC);
    const after = Math.max(AROUND.afterSec, (around?.afterSec ?? 0) + ROOM_SEC);
    const within = {
        fromSec: Math.max(0, Math.min(peakSec - before, (story?.fromSec ?? peakSec) - ROOM_SEC)),
        toSec: Math.min(durationSec, Math.max(peakSec + after, (story?.toSec ?? peakSec) + ROOM_SEC)),
    };
    const captions =
        source.site === "youtube"
            ? await downloadCaptions({ url: source.from, dir: clipsDir("vods", source.id), signal })
            : null;
    const levels = await soundAround(source, within, durationSec, signal);
    const words = captions ? spokenWords(captions.lines, within) : null;
    const range = rangeOf(moment, { levels, words, within });
    const { clip } = await cutCandidate({
        id: moment.momentId,
        range,
        quality: DRAFT_QUALITY,
        transcribe: false,
        interactive: false,
        by: { kind: "app", name: "prepare", session: null },
        signal,
    });
    return { clip, quality: "low", notes: edgeNotes(range) };
}

async function cutFromFile(moment: PreparedClip, source: PreparedSource, signal?: AbortSignal): Promise<CutMoment> {
    const { file } = moment;

    if (!file) {
        throw new Error(`${moment.momentId} names no file`);
    }

    const id = clipIdFrom(moment.momentId);
    const { durationSec } = await readMediaFacts({ input: file.path, signal });

    if (!durationSec) {
        throw new Error(`${file.path} has no length; it may not be a video`);
    }

    // On the clock of the stream, so the same numbers work for several files of one moment.
    const within = { fromSec: file.atSec, toSec: file.atSec + durationSec };
    const levels: Levels = {
        fromSec: file.atSec,
        stepSec: LEVEL_STEP_SEC,
        db: await soundLevels({ path: file.path, windowSec: LEVEL_STEP_SEC, signal }),
    };
    const range = rangeOf(moment, { levels, words: null, within });
    const dir = clipDir(id);
    const movie = join(dir, "movie.mp4");
    const cut = { fromSec: Math.max(0, range.fromSec - file.atSec), lengthSec: range.toSec - range.fromSec };
    mkdirSync(dir, { recursive: true });

    if (durationSec - cut.lengthSec <= SPARE_SEC && extname(file.path) === ".mp4") {
        copyFileSync(file.path, movie, constants.COPYFILE_FICLONE);
        cut.fromSec = 0;
    } else {
        await runVideoCommand({
            command: copyToMp4Command({ input: file.path, output: movie, cut, local: true }),
            signal,
        });
    }

    const facts = await readMediaFacts({ input: movie, signal });
    const fromSec = file.atSec + cut.fromSec;
    const clip = saveClip({
        version: 1,
        id,
        title: moment.title ?? source.title,
        streamer: source.streamer,
        language: null,
        movie,
        durationSec: facts.durationSec ?? cut.lengthSec,
        source: {
            site: source.site,
            url: file.url,
            fromSec,
            toSec: fromSec + (facts.durationSec ?? cut.lengthSec),
            chat: null,
        },
        candidateId: null,
        createdAt: new Date().toISOString(),
        origin: { kind: "moment", momentId: moment.momentId },
        clippedBy: file.by ?? null,
        why: moment.why,
    });
    return { clip, quality: "full", notes: edgeNotes(range) };
}

/** The clip of one moment, from its setup to the end of the reaction. A clip that is there is not cut again. */
export async function cutMoment(
    moment: PreparedClip,
    source: PreparedSource,
    { language, signal }: { language: string | null; signal?: AbortSignal }
): Promise<CutMoment> {
    const known = savedClip(clipIdFrom(moment.momentId));

    if (!known && source.kind === "clip") {
        throw new Error("The movie of this clip was moved or deleted.");
    }

    const made = known
        ? { clip: known, quality: source.kind === "recording" ? ("low" as const) : ("full" as const), notes: [] }
        : await (source.kind === "folder" ? cutFromFile : cutFromRecording)(moment, source, signal);
    const clip = changeClip(made.clip.id, (now) => ({
        title: known ? now.title : (moment.title ?? now.title),
        language: now.language ?? language,
    }));
    return { ...made, clip };
}
