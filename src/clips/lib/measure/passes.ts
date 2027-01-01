import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { discardParts } from "@app/video/stream/download";
import { abortableSleep } from "@genesiscz/utils/async";
import { median } from "@genesiscz/utils/math";
import { findHomes } from "../signals/picture-track";
import type { MeasuredSignal } from "../signals/registry";
import { type Asked, askedOf, chunksOf, isBrief, LISTEN_SEC, lastingTexts, openChunks, type Range } from "./chunks";
import type { NativeMeasure, PictureMeasureId } from "./native-measure";
import { briefSegments } from "./reactions";
import type { Recording, Rendition } from "./recording";
import type { Parts, Segment } from "./segments";
import { learnSpeed, type Measured } from "./speeds";
import { type Places, readPieces, readPlaces, type Stage, savePiece, savePlaces } from "./store";

export interface PassContext extends Asked, Range {
    recording: Recording;
    /** Where the numbers are kept, and where the parts lie until they are read. */
    dir: string;
    tmp: string;
    maxLoad: number;
    native: NativeMeasure;
    signal?: AbortSignal;
    /** Seconds of the recording that a stage has read now. */
    onRead(stage: Stage, sec: number): void;
}

function pictureMeasures({ zones, readsWords }: Asked, own: readonly PictureMeasureId[]): PictureMeasureId[] {
    const hasTexts = lastingTexts(zones).length > 0;
    return [...own, ...(readsWords ? (["words"] as const) : []), ...(hasTexts ? (["zones"] as const) : [])];
}

const within = (rendition: Rendition, { fromSec, toSec }: Range): Segment[] =>
    rendition.segments.filter((segment) => segment.fromSec < toSec && segment.fromSec + segment.durationSec > fromSec);

const since = (startedAt: number) => (performance.now() - startedAt) / 1000;

/** Loads segments, hands them to `read` and throws them away, whatever happens. */
async function withParts(
    context: PassContext,
    rendition: Rendition,
    input: { segments: readonly Segment[]; headsOnly?: boolean },
    read: (parts: Parts, loadSec: number) => Promise<void>
): Promise<void> {
    const { signal } = context;
    const dir = join(context.tmp, crypto.randomUUID());

    try {
        const startedAt = performance.now();
        const parts = await rendition.load({ ...input, dir, signal });

        if (parts) {
            await read(parts, since(startedAt));
        }
    } finally {
        if (existsSync(dir)) {
            discardParts(dir);
        }
    }
}

/** The share of the time that may be worked leaves the rest of it as a pause. */
async function restAfter(workSec: number, { maxLoad, signal }: Pick<PassContext, "maxLoad" | "signal">): Promise<void> {
    if (maxLoad < 100) {
        await abortableSleep(Math.min(60, workSec * (100 / maxLoad - 1)) * 1000, signal);
    }
}

function learn(stage: Stage, measured: Measured, context: PassContext): void {
    learnSpeed(stage, measured);
    context.onRead(stage, measured.readSec);
}

async function listenTo(parts: Parts, loadSec: number, chunk: Range, context: PassContext): Promise<void> {
    const { dir, native, maxLoad, signal } = context;
    const movie = await parts.file("sound", signal);
    const { tracks, seconds } = await native({ movie, listen: { sounds: context.sounds }, maxLoad, signal });
    savePiece(dir, "listen", {
        ...chunk,
        fromSec: parts.fromSec,
        tracks,
        covers: [chunk],
        asked: askedOf(context, "listen"),
    });
    const readSec = parts.toSec - parts.fromSec;
    learn("listen", { readSec, workSec: seconds * (maxLoad / 100), loadSec, bytes: parts.bytes }, context);
}

const threadsFor = (maxLoad: number) => Math.max(1, Math.round((availableParallelism() / 4) * (maxLoad / 100)));

async function glanceInto(parts: Parts, own: { loadSec: number; bytes: number }, chunk: Range, context: PassContext) {
    const { dir, zones, maxLoad, signal } = context;
    const startedAt = performance.now();
    const tracks = await parts.glance({ zones, threads: threadsFor(maxLoad), signal });
    savePiece(dir, "glance", {
        ...chunk,
        fromSec: parts.fromSec,
        tracks,
        covers: [chunk],
        asked: askedOf(context, "glance"),
    });
    const workSec = since(startedAt);
    learn("glance", { readSec: parts.toSec - parts.fromSec, workSec, ...own }, context);
    await restAfter(workSec, context);
}

/** The sound, and the smallest picture, of the whole range. A site without a sound of its own gives both in one load. */
export async function listenAndGlance(context: PassContext, stages: ReadonlySet<Stage>): Promise<void> {
    const listen = stages.has("listen") ? openChunks(context, "listen") : [];
    const glance = stages.has("glance") ? openChunks(context, "glance") : [];
    const has = (chunks: readonly Range[], chunk: Range) => chunks.some((other) => other.fromSec === chunk.fromSec);

    for (const chunk of chunksOf(context, LISTEN_SEC)) {
        const wants = { listen: has(listen, chunk), glance: has(glance, chunk) };
        const sound = wants.listen ? await context.recording.sound() : null;
        const small = wants.glance ? await context.recording.smallest() : null;
        const isOne = sound !== null && sound === small;

        if (sound) {
            await withParts(context, sound, { segments: within(sound, chunk) }, async (parts, loadSec) => {
                await listenTo(parts, loadSec, chunk, context);

                if (isOne) {
                    await glanceInto(parts, { loadSec: 0, bytes: 0 }, chunk, context);
                }
            });
        }

        if (small && !isOne) {
            await withParts(context, small, { segments: within(small, chunk) }, async (parts, loadSec) => {
                await glanceInto(parts, { loadSec, bytes: parts.bytes }, chunk, context);
            });
        }
    }
}

/** A face lower than this loses its lips and lids to the landmark model of macOS. */
const LEAST_FACE_POINTS = 60;
const SCOUTS = 60;
const FIRST_HEIGHT = 480;
const BETTER_HEIGHT = 720;

/** Finds where he sits, from some key frames spread over the recording, and the smallest picture that shows his face. */
export async function findPlaces(context: PassContext): Promise<Places> {
    const { recording, dir, native, maxLoad, signal } = context;
    const saved = readPlaces(dir);

    if (saved) {
        return saved;
    }

    const first = await recording.picture(FIRST_HEIGHT);
    // Over the whole recording, also when only a part of it is asked for: a place is a place because he comes back.
    const every = Math.max(1, Math.floor(first.segments.length / SCOUTS));
    const segments = first.segments.filter((_, i) => i % every === Math.floor(every / 2));
    let places: Places | null = null;
    await withParts(context, first, { segments, headsOnly: true }, async (parts) => {
        const movie = await parts.file("picture", signal);
        // Where the first picture of a part cannot be had alone, the parts are whole and one picture of each is enough.
        const fps = parts.headsOnly ? 30 : 0.1;
        const watch = { measures: ["face"] as const, windows: [], zones: [], fps, facesPerSec: fps };
        const { frames } = await native({ movie, watch, maxLoad, signal });
        const homes = findHomes({ frames, seenSec: recording.durationSec });
        const height = median(homes.slice(0, 1).map((home) => home.face.height * (first.height ?? FIRST_HEIGHT)));
        const isSmall = height !== null && height !== undefined && height < LEAST_FACE_POINTS;
        const chosen = isSmall ? await recording.picture(BETTER_HEIGHT) : first;
        places = savePlaces(dir, {
            quality: chosen.name,
            facePoints: height
                ? Math.round((height * (chosen.height ?? FIRST_HEIGHT)) / (first.height ?? FIRST_HEIGHT))
                : null,
            homes,
        });
    });
    return places ?? savePlaces(dir, { quality: first.name, facePoints: null, homes: [] });
}

const pictureOf = (places: Places, recording: Recording) =>
    recording.picture(Number(/^\d+/.exec(places.quality)?.[0] ?? FIRST_HEIGHT));

/** One key frame every ten seconds of the whole range: who is there, how he usually looks, what is written. */
export async function lookEveryTenSeconds(context: PassContext): Promise<void> {
    const { recording, dir, native, zones, maxLoad, signal } = context;
    const open = openChunks(context, "look");

    if (open.length === 0) {
        return;
    }

    const places = await findPlaces(context);
    const picture = await pictureOf(places, recording);
    const texts = lastingTexts(zones);

    for (const chunk of open) {
        await withParts(
            context,
            picture,
            { segments: within(picture, chunk), headsOnly: true },
            async (parts, loadSec) => {
                const movie = await parts.file("picture", signal);
                const fps = parts.headsOnly ? 30 : 0.1;
                const { frames, seconds, failed } = await native({
                    movie,
                    watch: {
                        measures: pictureMeasures(context, ["face", "hand"]),
                        windows: places.homes.map((home) => home.window),
                        zones: texts,
                        fps,
                        facesPerSec: fps,
                    },
                    maxLoad,
                    signal,
                });
                savePiece(dir, "look", {
                    ...chunk,
                    fromSec: parts.fromSec,
                    frames,
                    covers: [chunk],
                    failed: failed.map((item) => item.measure),
                    asked: askedOf(context, "look"),
                });
                learn(
                    "look",
                    {
                        readSec: chunk.toSec - chunk.fromSec,
                        workSec: seconds * (maxLoad / 100),
                        loadSec,
                        bytes: parts.bytes,
                    },
                    context
                );
            }
        );
    }
}

const coversOf = (segments: readonly Segment[]): Range[] =>
    segments.map(({ fromSec, durationSec }) => ({ fromSec, toSec: fromSec + durationSec }));

/** Twenty minutes, which are 220 MB. */
const READ_BATCH_SEC = 1200;

/** The texts that a game shows only for a moment, from every key frame of the places where a zone wants them. */
export async function readBriefTexts(context: PassContext, found: () => readonly MeasuredSignal[]): Promise<void> {
    const { recording, dir, native, maxLoad, signal } = context;
    const zones = context.zones.filter(isBrief);

    if (zones.length === 0) {
        return;
    }

    const everySec = Math.min(...zones.map((zone) => zone.everySec ?? Number.POSITIVE_INFINITY));
    const picture = await recording.picture(FIRST_HEIGHT);
    const segments = briefSegments(context, picture.segments, found);
    const lengthSec = segments.reduce((sum, { durationSec }) => sum + durationSec, 0);
    const size = Math.ceil(segments.length / Math.max(1, Math.round(lengthSec / READ_BATCH_SEC)));

    for (let at = 0; at < segments.length; at += size) {
        const batch = segments.slice(at, at + size);
        await withParts(context, picture, { segments: batch }, async (parts, loadSec) => {
            const startedAt = performance.now();
            const { movie, cells, readings } = await parts.sheets({
                zones,
                everySec,
                threads: threadsFor(maxLoad),
                signal,
            });
            const cutSec = since(startedAt);
            await restAfter(cutSec, context);
            const watch = { measures: ["sheet"] as const, windows: [], zones: cells, fps: 30, facesPerSec: 0 };
            const { frames, seconds, failed } = await native({ movie, watch, maxLoad, signal });
            const readSec = batch.reduce((sum, { durationSec }) => sum + durationSec, 0);
            savePiece(dir, "read", {
                fromSec: parts.fromSec,
                toSec: parts.toSec,
                frames: readings(frames),
                covers: coversOf(batch),
                failed: failed.map((item) => item.measure),
                asked: askedOf(context, "read"),
            });
            learn(
                "read",
                { readSec, workSec: cutSec + seconds * (maxLoad / 100), loadSec, bytes: parts.bytes },
                context
            );
        });
    }
}

/** Segments of this many places are loaded and read together, because each start of the app costs a second. */
const CLOSE_BATCH = 36;
const CLOSE_FPS = 15;
const CLOSE_FACES = 5;

/** Which of these stretches nobody has looked at closely yet, as the segments that hold them. */
function openSegments(rendition: Rendition, stretches: readonly Range[], dir: string): Segment[] {
    const covered = readPieces(dir, "close").flatMap((piece) => piece.covers);
    const isIn = (sec: number, ranges: readonly Range[]) =>
        ranges.some((range) => sec >= range.fromSec && sec <= range.toSec);
    return rendition.segments.filter((segment) => {
        const middle = segment.fromSec + segment.durationSec / 2;
        const touches = stretches.some(
            (range) => segment.fromSec < range.toSec && segment.fromSec + segment.durationSec > range.fromSec
        );
        return touches && !isIn(middle, covered);
    });
}

/** Every frame around the given moments: his face, his hands, how he moves. */
export async function lookClosely(context: PassContext, stretches: readonly Range[]): Promise<void> {
    const { recording, dir, native, zones, maxLoad, signal } = context;
    const places = await findPlaces(context);

    if (stretches.length === 0) {
        return;
    }

    const picture = await pictureOf(places, recording);
    const segments = openSegments(picture, stretches, dir);
    const texts = lastingTexts(zones);
    const hours = (context.toSec - context.fromSec) / 3600;

    for (let at = 0; at < segments.length; at += CLOSE_BATCH) {
        const batch = segments.slice(at, at + CLOSE_BATCH);
        await withParts(context, picture, { segments: batch }, async (parts, loadSec) => {
            const movie = await parts.file("picture", signal);
            const { frames, seconds } = await native({
                movie,
                watch: {
                    measures: pictureMeasures(context, ["face", "hand", "stir"]),
                    windows: places.homes.map((home) => home.window),
                    zones: texts,
                    fps: CLOSE_FPS,
                    facesPerSec: CLOSE_FACES,
                },
                maxLoad,
                signal,
            });
            savePiece(dir, "close", {
                fromSec: parts.fromSec,
                toSec: parts.toSec,
                frames,
                covers: coversOf(batch),
            });
            // The stretches are chosen per hour of the recording, so the speed is counted by the hour too.
            const readSec = (hours * 3600 * batch.length) / segments.length;
            learn("close", { readSec, workSec: seconds * (maxLoad / 100), loadSec, bytes: parts.bytes }, context);
        });
    }
}
