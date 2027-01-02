import { copyFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { openProject } from "@app/recorder/lib/edit";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { Clip } from "../clip";
import { readProposals } from "../proposals";
import { type AskedRange, clipSecondAt, lengthOf, type PlayedRange, playedRange, playsAt, spread } from "./clock";
import { inProof, readFrames } from "./frames";
import { onAt } from "./on-screen";
import { type SavedPicture, type StripCell, type StripRow, savePicture, saveStrip } from "./pictures";
import { agentDir, proofOf } from "./proof";
import { saidBetween, spokenLines } from "./spoken";

/** Old pictures go, so that a long session does not fill the disk. */
const KEPT_PICTURES = 80;
const FRAME_WIDTH = 240;
const STILL_WIDTH = 480;
const MOVIE_MOST_SEC = 60;
const FEWEST = 4;
const DEFAULT_MOST = 12;
export const MOST_FRAMES = 24;

const round = (value: number) => Math.round(value * 100) / 100;

function picturePath(clip: Clip, name: string): string {
    const dir = join(agentDir(clip.id), "looks");
    mkdirSync(dir, { recursive: true });
    const old = readdirSync(dir)
        .map((file) => join(dir, file))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

    for (const path of old.slice(KEPT_PICTURES)) {
        unlinkSync(path);
    }

    return join(dir, `${name}-${Date.now().toString(36)}`);
}

export interface LookInput {
    clip: Clip;
    /** Another state of the edit than the one on disk. */
    project?: EditProject;
    signal?: AbortSignal;
}

const editOf = async ({ clip, project }: LookInput) => project ?? (await openProject(clip.movie)).project;

/** Pictures of the result at its own seconds. */
async function resultFrames(input: LookInput & { edit: EditProject; seconds: readonly number[]; width: number }) {
    const { clip, edit, seconds, width, signal } = input;
    const part = { fromSec: Math.min(...seconds), toSec: Math.max(...seconds) + 0.1 };
    const proof = await proofOf({ clip, project: edit, part, signal });
    const pictures = await readFrames({
        movie: proof.movie,
        seconds: seconds.map((second) => inProof(proof.part, second)),
        width,
        lengthSec: proof.part.toSec - proof.part.fromSec,
        signal,
    });
    return { pictures, renderSec: proof.renderSec };
}

export interface Still extends SavedPicture {
    atSec: number;
    plays: number | null;
    /** The effects that are on; absent for the source, and for an edit that was only tried. */
    on?: string[];
    said: string;
    renderSec: number;
}

/** One picture of the result at a second of the clip, or of the source as it was cut. */
export async function stillOf(
    input: LookInput & {
        atSec: number;
        source?: boolean;
        width?: number;
        /** The edit was only tried. The list of effects belongs to the one on the disk, so none is named. */
        isTrial?: boolean;
    }
): Promise<Still> {
    const { clip, atSec, source = false, width = STILL_WIDTH, isTrial = false, signal } = input;
    const edit = await editOf(input);
    const plays = playsAt(edit, atSec);

    if (atSec < 0 || atSec > clip.durationSec) {
        throw new Error(`The clip runs from 0 to ${round(clip.durationSec)} s; there is no second ${atSec}`);
    }

    if (!source && plays === null) {
        throw new Error(`Second ${atSec} is cut out of the result. Look at the source with { source: true }`);
    }

    const shown =
        source || plays === null
            ? {
                  pictures: await readFrames({
                      movie: clip.movie,
                      seconds: [atSec],
                      width: Math.round(width * 1.6),
                      lengthSec: clip.durationSec,
                      signal,
                  }),
                  renderSec: 0,
              }
            : await resultFrames({ ...input, edit, seconds: [plays], width });
    const saved = await savePicture(shown.pictures[0], `${picturePath(clip, `still-${atSec}`)}.jpg`);
    const proposals = readProposals(clip.movie)?.proposals ?? [];
    return {
        ...saved,
        atSec,
        plays,
        ...(isTrial || source || plays === null ? {} : { on: onAt({ project: edit, proposals, plays }) }),
        said: saidBetween(spokenLines(clip.movie, edit), atSec - 1, atSec + 1),
        renderSec: shown.renderSec,
    };
}

/** One second of a clip in several versions, side by side: for a choice that has to be seen. */
export async function sheetOf({
    clip,
    variants,
    atSec,
    signal,
}: {
    clip: Clip;
    variants: ReadonlyArray<{ name: string; project: EditProject }>;
    atSec: number;
    signal?: AbortSignal;
}): Promise<SavedPicture & { atSec: number; renderSec: number }> {
    const cells: StripCell[] = [];
    let renderSec = 0;

    for (const { name, project } of variants) {
        const plays = playsAt(project, atSec);

        if (plays === null) {
            throw new Error(`Second ${atSec} is cut out of the result. Name another one with { at }`);
        }

        const shown = await resultFrames({ clip, edit: project, seconds: [plays], width: FRAME_WIDTH, signal });
        cells.push({ picture: shown.pictures[0], label: name, lines: [] });
        renderSec += shown.renderSec;
    }

    // Letters have to be seen, so the pictures of a sheet are larger than those of a strip.
    const saved = await saveStrip([{ name: "result", cells }], `${picturePath(clip, `sheet-${round(atSec)}`)}.jpg`, {
        mostColumns: cells.length > 4 ? Math.ceil(cells.length / 2) : cells.length,
    });
    return { ...saved, atSec, renderSec: round(renderSec) };
}

export interface StripInput extends LookInput, AskedRange {
    frames?: number;
    /** result: what a viewer gets. source: the cut moment as it was. both: two rows. */
    show?: "result" | "source" | "both";
}

export interface Strip extends SavedPicture {
    from: number;
    to: number;
    /** What stands under each picture, one line for each: "12.06 s (plays 2.16): own text, “look at this”". */
    frames: string[];
    renderSec: number;
}

const framesFor = ({ fromSec, toSec }: PlayedRange, asked: number | undefined) =>
    Math.min(MOST_FRAMES, asked ?? Math.min(DEFAULT_MOST, Math.max(FEWEST, Math.ceil(toSec - fromSec))));

async function rowOf(input: LookInput & { edit: EditProject; name: string; seconds: readonly number[] }) {
    const { clip, edit, name, seconds } = input;
    const proposals = readProposals(clip.movie)?.proposals ?? [];
    const lines = spokenLines(clip.movie, edit);
    const { pictures, renderSec } = await resultFrames({ ...input, width: FRAME_WIDTH });
    const frames = seconds.map((plays, index) => {
        const sec = clipSecondAt(edit, plays);
        const step = (seconds[index + 1] ?? plays + (seconds[1] ?? plays + 1) - seconds[0]) - plays;
        const next = clipSecondAt(edit, Math.min(plays + step, lengthOf(edit) - 0.001));
        const said = saidBetween(lines, sec, next > sec ? next : sec + step);
        const on = onAt({ project: edit, proposals, plays });
        return {
            sec,
            ...(Math.abs(plays - sec) > 0.05 ? { plays: round(plays) } : {}),
            on,
            said,
        };
    });
    const cells = pictures.map((picture, index): StripCell => {
        const { sec, plays, on, said } = frames[index];
        return {
            picture,
            label: plays === undefined ? `${sec} s` : `${sec} s (plays ${plays})`,
            lines: [...on.map((effect) => `• ${effect}`), ...(said ? [`“${said}”`] : [])],
        };
    });
    const told = cells.map(({ label }, index) => {
        const { on, said } = frames[index];
        const under = [...on, ...(said ? [`“${said}”`] : [])].join(", ");
        return under ? `${label}: ${under}` : label;
    });
    return { row: { name, cells }, told, renderSec };
}

/** Frames of the result over a part, each with its second, the effects that are on and the words up to the next one. */
export async function stripOf(input: StripInput): Promise<Strip> {
    const { clip, show = "result", signal } = input;
    const edit = await editOf(input);
    const range = playedRange(edit, input);
    const seconds = spread(range, framesFor(range, input.frames));
    const made = show === "source" ? null : await rowOf({ ...input, edit, name: "result", seconds });
    const clipSeconds = seconds.map((plays) => clipSecondAt(edit, plays));
    const source: StripRow | null =
        show === "result"
            ? null
            : {
                  name: "source",
                  cells: (
                      await readFrames({
                          movie: clip.movie,
                          seconds: clipSeconds,
                          width: FRAME_WIDTH,
                          lengthSec: clip.durationSec,
                          signal,
                      })
                  ).map((picture, index) => ({ picture, label: made ? "" : `${clipSeconds[index]} s`, lines: [] })),
              };
    const rows = [source, made?.row].filter((row) => row !== null && row !== undefined);
    const name = `strip-${round(range.fromSec)}-${round(range.toSec)}`;
    const saved = await saveStrip(rows, `${picturePath(clip, name)}.jpg`);
    return {
        ...saved,
        from: clipSeconds[0],
        to: clipSeconds.at(-1) ?? clipSeconds[0],
        frames: made?.told ?? clipSeconds.map((sec) => `${sec} s`),
        renderSec: made?.renderSec ?? 0,
    };
}

export interface MoviePart {
    path: string;
    seconds: number;
    from: number;
    to: number;
    renderSec: number;
}

/** A small movie of a part of the result with its sound. */
export async function moviePartOf(input: LookInput & AskedRange): Promise<MoviePart> {
    const { clip, signal } = input;
    const edit = await editOf(input);
    const range = playedRange(edit, input);

    if (range.toSec - range.fromSec > MOVIE_MOST_SEC) {
        throw new Error(`Ask for at most ${MOVIE_MOST_SEC} s, for example movie({ from: 0, to: 20 })`);
    }

    const proof = await proofOf({ clip, project: edit, part: range, signal });
    const path = `${picturePath(clip, `movie-${round(range.fromSec)}-${round(range.toSec)}`)}.mp4`;
    const seconds = round(range.toSec - range.fromSec);

    if (proof.part.toSec - proof.part.fromSec - seconds < 0.05) {
        copyFileSync(proof.movie, path);
    } else {
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y".split(" "),
                ...["-ss", inProof(proof.part, range.fromSec).toFixed(3), "-t", String(seconds), "-i", proof.movie],
                ..."-c:v libx264 -preset veryfast -crf 26 -pix_fmt yuv420p -c:a aac -movflags +faststart".split(" "),
                path,
            ],
            signal,
        });
    }

    return {
        path,
        seconds,
        from: clipSecondAt(edit, range.fromSec),
        to: clipSecondAt(edit, range.toSec - 0.001),
        renderSec: proof.renderSec,
    };
}

export interface Comparison extends SavedPicture {
    seconds: number[];
    renderSec: number;
}

/** The same seconds of the clip in two states of its edit, one under the other. */
export async function comparisonOf({
    clip,
    before,
    after,
    from,
    to,
    frames,
    signal,
}: Omit<LookInput, "project"> & {
    before: EditProject;
    after: EditProject;
    from: number;
    to: number;
    frames?: number;
}): Promise<Comparison> {
    const count = Math.min(8, frames ?? 6);
    const wanted = spread({ fromSec: from, toSec: to }, count * 3);
    const both = wanted.filter((sec) => playsAt(before, sec) !== null && playsAt(after, sec) !== null);

    if (both.length === 0) {
        throw new Error(`No second of ${from} to ${to} plays in both states. Look at each with strip()`);
    }

    const step = both.length / Math.min(count, both.length);
    const seconds = Array.from({ length: Math.min(count, both.length) }, (_, index) => both[Math.floor(step * index)]);
    const row = async (name: string, edit: EditProject) => {
        const plays = seconds.map((sec) => playsAt(edit, sec) ?? 0);
        const { pictures, renderSec } = await resultFrames({
            clip,
            edit,
            seconds: plays,
            width: FRAME_WIDTH,
            signal,
        });
        const cells = pictures.map((picture, index) => ({
            picture,
            label: name === "after" ? `${seconds[index]} s` : "",
            lines: [],
        }));
        return { row: { name, cells }, renderSec };
    };
    const old = await row("before", before);
    const now = await row("after", after);
    const path = `${picturePath(clip, `compare-${round(from)}-${round(to)}`)}.jpg`;
    return {
        ...(await saveStrip([old.row, now.row], path)),
        seconds,
        renderSec: round(old.renderSec + now.renderSec),
    };
}
