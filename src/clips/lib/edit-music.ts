import { existsSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import {
    clipOutputUs,
    type EditProject,
    outputDurationUs,
    outputTimeOf,
    sourceTimeOf,
} from "@genesiscz/utils/recording-editor/project";
import { audioFileDurationUs } from "@genesiscz/utils/recording-editor/voiceovers";
import { z } from "zod";
import { fileMemory } from "./file-memory";
import { readJsonFile, writeJsonFile } from "./json-file";
import { assertRan, runNativeScan } from "./native-scan";

/** The beats of the music that a person put under the clip: `<movie>.music.json`, read once per file. */
const musicFileSchema = z.object({
    version: z.literal(1),
    file: z.string(),
    size: z.number(),
    mtimeMs: z.number(),
    durationSec: z.number().positive(),
    beats: z.array(z.object({ atSec: z.number(), bar: z.boolean() })),
});
export type MusicFile = z.infer<typeof musicFileSchema>;

const musicPathFor = (movie: string) => `${movie}.music.json`;

export interface PlayedBeat {
    outSec: number;
    /** The moment of the movie that shows then. */
    sourceSec: number;
    bar: boolean;
}

/** The music under the edit, on the clock of the finished clip. */
export interface EditMusic {
    name: string;
    startSec: number;
    /** Null when nobody has read the beats of this file yet. */
    beatSec: number | null;
    lengthSec: number;
    /** Where the finished clip changes its picture: its cuts and the starts of its zooms. */
    hits: number[];
    /** The beats as they play when the music starts at this second of its file. */
    beats(startSec: number): PlayedBeat[];
    toOutput(sourceSec: number): number | undefined;
}

function trackOf(movie: string, edit: EditProject): string | undefined {
    const file = edit.audio.music?.file;
    const path = file ? resolve(dirname(movie), file) : undefined;
    return path && existsSync(path) ? path : undefined;
}

const lengths = fileMemory<Promise<number | undefined>>(50);

/** How long music that plays once is heard. Undefined: it plays on to the end of the clip, or its file cannot be read. */
export async function playedOnceUs(movie: string, edit: EditProject): Promise<number | undefined> {
    const { music } = edit.audio;
    const track = trackOf(movie, edit);

    if (music?.loop !== false || !track) {
        return undefined;
    }

    const lengthUs = await lengths(track, () =>
        audioFileDurationUs(track).catch((error) => {
            logger.warn({ error, track }, "the length of the music could not be read");
            return undefined;
        })
    );
    // As the app lays it (MusicMix.add): it starts half a second before the end of the file at the latest.
    return lengthUs ? lengthUs - Math.min((music.startMs ?? 0) * 1000, Math.max(0, lengthUs - 500_000)) : undefined;
}

function readBeats(movie: string, track: string): MusicFile | undefined {
    const saved = readJsonFile(musicPathFor(movie), musicFileSchema);
    const { size, mtimeMs } = statSync(track);
    return saved && saved.file === track && saved.size === size && saved.mtimeMs === mtimeMs ? saved : undefined;
}

/** Reads the beats of the edit's music with the app, when it has some that nobody has read. */
export async function scanEditMusic(
    movie: string,
    edit: EditProject,
    options: { maxLoad: number; signal?: AbortSignal },
    runScan: typeof runNativeScan = runNativeScan
): Promise<MusicFile | null> {
    const track = trackOf(movie, edit);

    if (!track) {
        return null;
    }

    const saved = readBeats(movie, track);

    if (saved) {
        return saved;
    }

    const { size, mtimeMs } = statSync(track);
    const scan = await runScan({ ...options, movie: track, sensors: ["beat"], webcamBox: null });
    // A saved file is never read again, so an empty list from a failed sensor would stay for good.
    assertRan(scan, "beat", "The list of the beats");
    return writeJsonFile(musicPathFor(movie), musicFileSchema, {
        version: 1,
        file: track,
        size,
        mtimeMs,
        durationSec: (await audioFileDurationUs(track)) / 1e6,
        beats: scan.facts.flatMap((fact) =>
            fact.kind === "beat" ? [{ atSec: fact.atSec, bar: fact.bar ?? false }] : []
        ),
    });
}

/** The beats of a file that starts at `startSec` and then plays from its beginning again, over `lengthSec`. */
export function playedBeats(
    music: Pick<MusicFile, "beats" | "durationSec">,
    { startSec, lengthSec, loop }: { startSec: number; lengthSec: number; loop: boolean }
): Array<{ outSec: number; bar: boolean }> {
    const played: Array<{ outSec: number; bar: boolean }> = [];

    for (let from = -startSec; from < lengthSec; from += music.durationSec) {
        for (const beat of music.beats) {
            const outSec = from + beat.atSec;

            if (outSec >= 0 && outSec < lengthSec) {
                played.push({ outSec, bar: beat.bar });
            }
        }

        if (!loop) {
            break;
        }
    }

    return played;
}

/** Every second of the output that shows this second of the source: a replayed range shows it again. */
function outputSecsOf(edit: EditProject, sourceUs: number): number[] {
    const times = new Set<number>();
    let start = 0;

    for (const clip of edit.clips) {
        if (sourceUs >= clip.fromUs && sourceUs <= clip.toUs) {
            times.add(start + Math.round((sourceUs - clip.fromUs) / clip.speed));
        }

        start += clipOutputUs(clip);
    }

    return [...times].map((us) => us / 1e6);
}

function median(values: number[]): number | null {
    return values.sort((a, b) => a - b)[values.length >> 1] ?? null;
}

export function editMusic(movie: string, edit: EditProject): EditMusic | null {
    const track = trackOf(movie, edit);
    const music = edit.audio.music;

    if (!track || !music) {
        return null;
    }

    const known = readBeats(movie, track);
    const lengthSec = outputDurationUs(edit) / 1e6;
    const cuts: number[] = [];
    let atUs = 0;

    for (const [index, clip] of edit.clips.entries()) {
        const before = edit.clips[index - 1];

        if (before && (before.toUs !== clip.fromUs || before.speed !== clip.speed)) {
            cuts.push(atUs / 1e6);
        }

        atUs += clipOutputUs(clip);
    }

    const toOutput = (sourceSec: number) => {
        const outUs = outputTimeOf(edit, Math.round(sourceSec * 1e6));
        return outUs === undefined ? undefined : outUs / 1e6;
    };
    const gaps = known ? known.beats.slice(1).map((beat, index) => beat.atSec - known.beats[index].atSec) : [];
    return {
        name: basename(track),
        startSec: (music.startMs ?? 0) / 1000,
        beatSec: median(gaps),
        lengthSec,
        hits: [...cuts, ...edit.zooms.flatMap((zoom) => outputSecsOf(edit, zoom.startUs))].sort((a, b) => a - b),
        beats: (startSec) =>
            (known ? playedBeats(known, { startSec, lengthSec, loop: music.loop !== false }) : []).map((beat) => ({
                ...beat,
                sourceSec: sourceTimeOf(edit, Math.round(beat.outSec * 1e6)) / 1e6,
            })),
        toOutput,
    };
}
