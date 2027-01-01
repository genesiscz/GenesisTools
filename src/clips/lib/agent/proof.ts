import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
    exportAnswerSchema,
    exportArgv,
    faceAnswer,
    requireRecorderPart,
    runFaceProcess,
} from "@app/recorder/lib/library";
import { genesisAppBundlePath } from "@genesiscz/utils/macos/genesis-app";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { type EditProject, editProjectSchema, partOf, writeProject } from "@genesiscz/utils/recording-editor/project";
import { hasAudio, readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { z } from "zod";
import type { Clip } from "../clip";
import { readJsonFile, writeJsonFile } from "../json-file";
import { clipDir, clipsDir, transcriptPathFor } from "../paths";
import { editKey, inItsShape, previewLook } from "../preview";
import { lengthOf, type PlayedRange } from "./clock";
import { tell } from "./notices";
import { joinSegments, patchPlan, type Segment } from "./patch";

/** A small, true rendering of the edit or of a part of it. Every look at a clip reads its frames from one. */
export interface Proof {
    movie: string;
    /** The part of the result that it holds. */
    part: PlayedRange;
    /** The edit that it shows. */
    project: EditProject;
    /** The time that the drawing took; 0 when a proof was there or could be put together from an earlier one. */
    renderSec: number;
}

/** Kept per clip, so that looking back after an undo costs nothing. A proof of 30 s is up to 10 MB. */
const KEPT = 4;
/** A little more than was asked, so that the next look beside it needs no new drawing. */
const AROUND_SEC = 0.75;
/** From here on the whole clip is drawn: it serves every later look. */
const WHOLE_FROM = 0.6;
const START_SEC = 90;
/**
 * A second of the result takes 0.1 to 0.17 s to draw, so a look up to this length is a matter of seconds and does not
 * wait behind an export or a scan. A longer one is heavy work like they are.
 */
const SHORT_LOOK_SEC = 120;
/** A shorter drawing is over before anybody has read that it began. */
const TOLD_FROM_SEC = 10;

/** What a proof of a whole clip shows, so that the next state of the edit can take from it what stayed the same. */
const shownSchema = z.object({ version: z.literal(1), files: z.string(), edit: editProjectSchema });

export const agentDir = (clipId: string) => join(clipDir(clipId), "agent");
const beside = (movie: string, ending: string) => movie.replace(/\.mp4$/, ending);
const FACES = ".faces.json";
const SHOWN = ".shown.json";
export const facesPathOf = (proof: string) => beside(proof, FACES);

const stamp = (path: string) => (existsSync(path) ? [statSync(path).mtimeMs, statSync(path).size] : null);
/** The movie, the words that captions read and the app that draws; another version of one of them is another picture. */
const filesOf = (clip: Clip) =>
    [clip.movie, transcriptPathFor(clip.movie), join(genesisAppBundlePath(), "Contents/MacOS/GenesisTools")]
        .map(stamp)
        .join("|");

const nameOf = (key: string, { fromSec, toSec }: PlayedRange) =>
    `proof-${key}-${Math.round(fromSec * 1000)}-${Math.round(toSec * 1000)}.mp4`;

/** The proofs of a clip, the newest first. */
function proofsIn(dir: string): string[] {
    return (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => /^proof-\w+-\d+-\d+\.mp4$/.test(name))
        .map((name) => join(dir, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

function ageAndSize(movie: string): { at: number; bytes: number } {
    const file = statSync(movie, { throwIfNoEntry: false });
    return { at: file?.mtimeMs ?? 0, bytes: file?.size ?? 0 };
}

/** A proof on disk that holds the part. */
function known(dir: string, key: string, part: PlayedRange): Pick<Proof, "movie" | "part"> | undefined {
    for (const movie of proofsIn(dir)) {
        const range = new RegExp(`proof-${key}-(\\d+)-(\\d+)\\.mp4$`).exec(movie);

        if (range) {
            const held = { fromSec: Number(range[1]) / 1000, toSec: Number(range[2]) / 1000 };

            if (held.fromSec <= part.fromSec + 0.002 && held.toSec >= part.toSec - 0.002) {
                return { movie, part: held };
            }
        }
    }

    return undefined;
}

function forget(paths: readonly string[]): void {
    for (const path of paths) {
        if (existsSync(path)) {
            unlinkSync(path);
        }
    }
}

/** The looks at clips that nobody works on any more: the newest of all clips together stay up to this size. */
const MOST_BYTES = 1_000_000_000;

function forgetOld(dir: string): void {
    const clips = clipsDir("clips");
    const all = readdirSync(clips)
        .flatMap((id) => proofsIn(join(clips, id, "agent")))
        .map((movie) => ({ movie, ...ageAndSize(movie) }))
        .sort((a, b) => b.at - a.at);
    let bytes = 0;
    const beyond = all.filter((look) => {
        bytes += look.bytes;
        return bytes > MOST_BYTES;
    });

    const own = proofsIn(dir);
    const isWhole = (movie: string) => existsSync(beside(movie, SHOWN));
    // The short ones of a sheet or of single pictures do not push a whole one out, which later looks are made from.
    const old = [...own.filter(isWhole).slice(KEPT), ...own.filter((movie) => !isWhole(movie)).slice(2 * KEPT)];

    for (const movie of [...old, ...beyond.map((look) => look.movie)]) {
        forget([movie, beside(movie, FACES), beside(movie, SHOWN)]);
    }
}

const running = new Map<string, Promise<number>>();

async function render(project: EditProject, movie: string, lengthSec: number, signal?: AbortSignal): Promise<number> {
    requireRecorderPart("look at a clip");
    const edit = beside(movie, ".edit.json");
    const fresh = beside(movie, `.${process.pid}.new.mp4`);
    // Rendering runs faster than the clip plays; the rest is for a Mac under load and the start of the app.
    const mostMs = (START_SEC + lengthSec * 6) * 1000;
    let started = Date.now();
    let isLate = false;
    writeProject(edit, project);

    try {
        const draw = async () => {
            // The time runs from here on: a wait for other work is no fault of the drawing.
            started = Date.now();
            const deadline = AbortSignal.timeout(mostMs);
            const answer = await runFaceProcess(
                exportArgv(edit, fresh, previewLook(project)),
                signal ? AbortSignal.any([signal, deadline]) : deadline
            );
            isLate = deadline.aborted;
            return answer;
        };
        const run = await (lengthSec > SHORT_LOOK_SEC
            ? heavyTurn("Clips draws a long look at a clip", draw, { signal })
            : draw());
        const answer = faceAnswer(run, exportAnswerSchema, "export");

        if (!answer.ok) {
            throw new Error(
                isLate
                    ? `The picture was not ready after ${Math.round((Date.now() - started) / 1000)} s. The Mac is busy: ask for a shorter part, or try again`
                    : (answer.error ?? "the clip could not be rendered")
            );
        }

        renameSync(fresh, movie);
        return (Date.now() - started) / 1000;
    } finally {
        forget([edit, fresh]);
    }
}

/** Draws a part of an edit once, also when two looks ask for it at the same time. */
async function drawn(
    dir: string,
    {
        clipId,
        key,
        project,
        part,
        signal,
    }: { clipId: string; key: string; project: EditProject; part: PlayedRange; signal?: AbortSignal }
): Promise<{ movie: string; renderSec: number }> {
    const movie = join(dir, nameOf(key, part));
    const isWhole = part.fromSec === 0 && part.toSec === lengthOf(project);
    const shown = isWhole ? project : partOf(project, part.fromSec * 1e6, part.toSec * 1e6);
    const seconds = part.toSec - part.fromSec;

    if (seconds > TOLD_FROM_SEC && !running.has(movie)) {
        tell(
            clipId,
            `Draws ${Math.round(seconds)} s of the clip anew: ${Math.ceil(seconds * 0.15)} s on a quiet Mac, and several times that on a busy one`
        );
    }

    const work =
        running.get(movie) ??
        render(shown, movie, part.toSec - part.fromSec, signal).finally(() => running.delete(movie));
    running.set(movie, work);
    return { movie, renderSec: Math.round((await work) * 10) / 10 };
}

/** The proof of an earlier state from which most of this one can be taken. */
function baseFor(dir: string, files: string, project: EditProject): { movie: string; plan: Segment[] } | undefined {
    return proofsIn(dir)
        .flatMap((movie) => {
            const shown = readJsonFile(beside(movie, SHOWN), shownSchema);
            const plan = shown?.files === files ? patchPlan(shown.edit, project) : null;
            return plan ? [{ movie, plan, fresh: plan.find((item) => item.from === "new") }] : [];
        })
        .sort((a, b) => lengthOfNew(a.fresh) - lengthOfNew(b.fresh))[0];
}

const lengthOfNew = (segment: Segment | undefined) => (segment ? segment.toSec - segment.fromSec : 0);
/** A frame more at each end, so that a stretch that is cut out of the new part never lacks its last one. */
const SPARE_SEC = 0.1;

/** The whole proof made of an earlier one and, where something changed, of a short new part. */
async function patched(
    dir: string,
    {
        clipId,
        key,
        files,
        project,
        mostSec,
        signal,
    }: { clipId: string; key: string; files: string; project: EditProject; mostSec: number; signal?: AbortSignal }
): Promise<{ movie: string; renderSec: number } | null> {
    const base = baseFor(dir, files, project);
    const fresh = base?.plan.find((segment) => segment.from === "new");

    if (!base || lengthOfNew(fresh) > mostSec) {
        return null;
    }

    const length = lengthOf(project);
    const part = fresh && {
        fromSec: Math.max(0, fresh.fromSec - SPARE_SEC),
        toSec: Math.min(length, fresh.toSec + SPARE_SEC),
    };
    const made = part ? await drawn(dir, { clipId, key, project, part, signal }) : null;
    const movie = join(dir, nameOf(key, { fromSec: 0, toSec: length }));
    const output = beside(movie, `.${process.pid}.new.mp4`);

    try {
        await joinSegments({
            segments: base.plan,
            old: base.movie,
            fresh: made && part ? { movie: made.movie, startSec: part.fromSec } : null,
            hasSound: hasAudio(await readMediaFacts({ input: base.movie, signal })),
            output,
            signal,
        });
        renameSync(output, movie);
        return { movie, renderSec: made?.renderSec ?? 0 };
    } finally {
        forget([output, ...(made ? [made.movie] : [])]);
    }
}

/** The proof of a part of an edit; without `part` of the whole. The edit on disk is not touched. */
export async function proofOf({
    clip,
    project: edit,
    part,
    signal,
}: {
    clip: Clip;
    project: EditProject;
    part?: PlayedRange;
    signal?: AbortSignal;
}): Promise<Proof> {
    const project = await inItsShape(edit);
    const dir = agentDir(clip.id);
    const files = filesOf(clip);
    // Two edits with one key show the same pictures.
    const key = Bun.hash(`${editKey(project)} ${files}`).toString(16);
    const length = lengthOf(project);
    const whole = { fromSec: 0, toSec: length };
    const asked = part ?? whole;
    const found = known(dir, key, asked);

    if (found) {
        return { ...found, project, renderSec: 0 };
    }

    mkdirSync(dir, { recursive: true });
    const wide = {
        fromSec: Math.max(0, asked.fromSec - AROUND_SEC),
        toSec: Math.min(length, asked.toSec + AROUND_SEC),
    };
    // One picture of a clip that changed everywhere needs its own second and not the whole clip.
    const mostSec = part ? 2 * (wide.toSec - wide.fromSec) : Number.POSITIVE_INFINITY;
    const fromBefore = await patched(dir, { clipId: clip.id, key, files, project, mostSec, signal });
    const held = fromBefore || wide.toSec - wide.fromSec >= length * WHOLE_FROM ? whole : wide;
    const { movie, renderSec } =
        fromBefore ?? (await drawn(dir, { clipId: clip.id, key, project, part: held, signal }));

    if (held === whole) {
        writeJsonFile(beside(movie, SHOWN), shownSchema, { version: 1, files, edit: project });
    }

    forgetOld(dir);
    return { movie, part: held, project, renderSec };
}
