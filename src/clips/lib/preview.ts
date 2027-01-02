import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { computeEdit, openProject } from "@app/recorder/lib/edit";
import { exportAnswerSchema, exportArgv, type FaceRun, faceAnswer } from "@app/recorder/lib/library";
import { SafeJSON } from "@genesiscz/utils/json";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { formatOfAspect } from "@genesiscz/utils/recording-editor/formats";
import {
    canvasShape,
    type EditOp,
    type EditProject,
    outputDurationUs,
    outputTimeOf,
    parseProject,
    partOf,
    playedUs,
    projectFileText,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { captionsReplaced } from "./captions-standing";
import type { Clip } from "./clip";
import { clipFormat } from "./clip-format";
import { layoutsUnder } from "./director-rules";
import { drawnBy } from "./drawn-by";
import { portraitFrame } from "./effects/portrait";
import { readJsonFile, writeJsonFile } from "./json-file";
import { holesStamp, movieHoles } from "./movie-holes";
import { movieMark } from "./movie-mark";
import { clipDir } from "./paths";
import { type Proposal, readProposals } from "./proposals";
import { ensureSounds } from "./sounds";
import { choose, parseChoice } from "./variants";
import { renewVoice } from "./voice";

/** Small on purpose: a person judges the cut, the text and the zoom, and the Mac stays cool. An upright one is 360x640. */
const PREVIEW_PIXELS = 360 * 640;
const even = (pixels: number) => Math.round(pixels / 2) * 2;

/** The size of a preview: the shape that the export has, with as many pixels for each shape. */
export function previewLook(project: Pick<EditProject, "frame">): { width: number; height: number; fps: number } {
    const { width, height } = clipFormat(project).full;
    const share = Math.sqrt(PREVIEW_PIXELS / (width * height));
    return { width: even(width * share), height: even(height * share), fps: 30 };
}

/** What plays before and after an effect, so it is seen against the plain picture. */
const AROUND_US = 1_000_000;
/** An effect longer than this is judged over the whole clip. */
const LONGEST_PART_SEC = 12;
const UPRIGHT: EditOp = portraitFrame();

export const previewSpanSchema = z.object({
    /** Where the span starts in the preview. */
    atSec: z.number(),
    /** The part of the clip's own movie that plays there. */
    fromSec: z.number(),
    toSec: z.number(),
    speed: z.number(),
});
export type PreviewSpan = z.infer<typeof previewSpanSchema>;

const savedSchema = z.object({ version: z.literal(1), key: z.string(), spans: z.array(previewSpanSchema) });

const savedKey = (path: string) => readJsonFile(path, savedSchema)?.key;

/** The spans that were saved with a preview when it was rendered; null for a movie that has none, such as an export. */
export const savedSpansOf = (movie: string): PreviewSpan[] | null =>
    readJsonFile(movie.replace(/\.mp4$/, ".json"), savedSchema)?.spans ?? null;

export interface PreviewPlan {
    project: EditProject;
    spans: PreviewSpan[];
    /** The same for two edits that would render the same pictures. */
    key: string;
    movie: string;
    edit: string;
    saved: string;
}

export function spansOf(project: EditProject): PreviewSpan[] {
    let at = 0;
    return project.clips.map((clip) => {
        const span = { atSec: at / 1e6, fromSec: clip.fromUs / 1e6, toSec: clip.toUs / 1e6, speed: clip.speed };
        at += Math.round((clip.toUs - clip.fromUs) / clip.speed);
        return span;
    });
}

/** What plays of the clip after a start that shows a later moment first. */
const AFTER_TEASER_US = 3_000_000;

/**
 * The output part that shows a proposal that plays something again: the scene as it happens, and then all of its replay.
 * A moment that plays first, before its own time, is shown with a little of what follows it. Null: it replays nothing.
 */
function replayPart(ops: readonly EditOp[], project: EditProject): { fromUs: number; toUs: number } | null {
    const again = ops.flatMap((op) =>
        op.op === "speed" && op.replayAt !== undefined
            ? [{ fromUs: Number(op.from) * 1e6, toUs: Number(op.to) * 1e6, atUs: Number(op.replayAt) * 1e6, op }]
            : []
    );

    if (again.length === 0) {
        return null;
    }

    const pieces = spansOf(project).map((span) => ({
        ...span,
        startUs: span.atSec * 1e6,
        endUs: (span.atSec + (span.toSec - span.fromSec) / span.speed) * 1e6,
    }));
    const teaser = again.find((item) => item.atUs < item.fromUs);

    if (teaser) {
        const first = pieces.find((piece) => Math.abs(piece.fromSec * 1e6 - teaser.fromUs) < 2_000);

        if (!first) {
            return null;
        }

        const inserted = again.reduce((sum, item) => sum + (item.toUs - item.fromUs) / item.op.factor, 0);
        return { fromUs: 0, toUs: first.startUs + inserted + AFTER_TEASER_US };
    }

    const lo = Math.min(...again.map((item) => item.fromUs));
    const hi = Math.max(...again.map((item) => item.toUs));
    const from = outputTimeOf(project, Math.max(0, lo - AROUND_US)) ?? outputTimeOf(project, lo);
    const ends = pieces.filter((piece) => piece.toSec * 1e6 > lo + 2_000 && piece.fromSec * 1e6 < hi - 2_000);

    return from === undefined || ends.length === 0
        ? null
        : { fromUs: from, toUs: Math.max(...ends.map((piece) => piece.endUs)) + AROUND_US };
}

/**
 * The played part around a proposal. A replay plays a stretch twice, and both belong to the part. When its lead-in was cut
 * out, the part starts where the clip goes on after that cut.
 */
export function partAround(
    { atSec, toSec, ops = [] }: Pick<Proposal, "atSec" | "toSec"> & { ops?: readonly EditOp[] },
    project: EditProject
): EditProject {
    const replay = replayPart(ops, project);

    if (replay) {
        return partOf(project, replay.fromUs, Math.min(outputDurationUs(project), replay.toUs));
    }

    if (playedUs(project, atSec * 1e6, Math.max(toSec, atSec + 0.1) * 1e6) === 0) {
        throw new Error("This stands in a part that was cut out of the clip, so nothing of it can be seen.");
    }

    const until = toSec * 1e6 + AROUND_US;
    const wanted = Math.max(0, atSec * 1e6 - AROUND_US);
    const next = Math.min(...project.clips.map(({ fromUs }) => fromUs).filter((fromUs) => fromUs > wanted));
    const from = outputTimeOf(project, wanted) ?? outputTimeOf(project, next) ?? 0;
    const length = playedUs(project, wanted, until);
    return partOf(project, from, Math.min(outputDurationUs(project), from + length));
}

export const isUpright = (project: EditProject) => {
    const shape = canvasShape(project);
    return shape.height > shape.width;
};

async function applied(project: EditProject, ops: readonly EditOp[]): Promise<EditProject> {
    return ops.length > 0 ? (await computeEdit({ project, ops, fresh: true })).project : project;
}

/** Somebody gave the clip a shape: it is upright, or it has another format, as a wide video of many clips does. */
export const hasShape = (project: EditProject): boolean =>
    isUpright(project) || formatOfAspect(project.frame?.aspect) !== undefined;

/** An edit without a shape is exported upright, so whatever shows it shows that too. */
export async function inItsShape(edit: EditProject): Promise<EditProject> {
    return hasShape(edit) ? edit : applied(edit, [UPRIGHT]);
}

/**
 * Two edits with one key render the same pictures, by the app that draws them now. The edit is read back as it is saved, so an accepted effect has the
 * key of its preview. The ids are made anew each time and draw nothing, but the order of the layers names them, so each
 * id becomes its number in the file.
 */
export function editKey(project: EditProject): string {
    const saved = parseProject(projectFileText({ ...project, revision: 0, updatedBy: undefined }), "preview");
    const text = SafeJSON.stringify([saved, previewLook(saved), drawnBy()], { strict: true });
    const ids = [...new Set([...text.matchAll(/"id":("[^"]*")/g)].map((match) => match[1]))];
    const numbered = ids.reduce((rest, id, index) => rest.replaceAll(id, `"#${index}"`), text);
    return Bun.hash(numbered).toString(16);
}

function proposalOf(clip: Clip, name: string): Proposal {
    const { id, variant } = parseChoice(name);
    const known = readProposals(clip.movie)?.proposals ?? [];
    const whole = known.find((item) => item.id === name);
    const proposal = whole ?? known.find((item) => item.id === id);

    if (!proposal) {
        throw new Error(`No proposal ${name}`);
    }

    return whole ? choose(whole, null) : choose(proposal, variant);
}

/** What the preview shows: the edit as it is, or with one open proposal in it. The edit on disk never changes. */
/**
 * A video of clips is joined again under the same edit: another colour of its intro changes no second and no note. So its
 * pictures belong to that one movie. The movie of a clip stays as it was loaded.
 */
export const joinedMark = ({ origin, movie }: Clip): string | undefined =>
    origin?.kind === "compilation" ? (movieMark(movie)?.replaceAll(/\D+/g, "-") ?? undefined) : undefined;

export async function planPreview(clip: Clip, proposalId?: string): Promise<PreviewPlan> {
    const opened = await openProject(clip.movie);
    const proposal = proposalId ? proposalOf(clip, proposalId) : null;
    const isOpen = proposal !== null && proposal.state !== "accepted";
    const under = isOpen ? layoutsUnder(readProposals(clip.movie)?.proposals ?? [], [proposal]) : [];
    const added = isOpen ? [...under, proposal].flatMap(({ ops }) => ops) : [];
    // The sounds that an effect makes itself are written before they are measured.
    ensureSounds(added);
    const edit = await applied(opened.project, [...captionsReplaced(opened.project, added), ...added]);
    const project = await inItsShape(edit);
    const isPart = proposal && proposal.toSec - proposal.atSec <= LONGEST_PART_SEC;
    const shown = isPart ? partAround(proposal, project) : project;
    const dir = join(clipDir(clip.id), "previews");
    await movieHoles(clip.movie);
    await renewVoice(shown);
    // A movie that lost parts, and the same one loaded again, are not the same picture and sound.
    const key = [editKey(shown), holesStamp(clip.movie), joinedMark(clip)].filter(Boolean).join("-");
    const own = isPart ? proposal.id.replaceAll(/[^\w-]/g, "-") : proposal ? "whole-try" : "whole";
    // Accepting an effect makes the whole edit what its try already shows.
    const slot = [own, "whole", "whole-try"].find((name) => savedKey(join(dir, `${name}.json`)) === key) ?? own;
    mkdirSync(dir, { recursive: true });
    return {
        project: shown,
        spans: spansOf(shown),
        key,
        movie: join(dir, `${slot}.mp4`),
        edit: join(dir, `${slot}.edit.json`),
        saved: join(dir, `${slot}.json`),
    };
}

/** Whether the file on disk shows exactly this plan. Each slot keeps one file, so previews never pile up. */
export function isRendered(plan: PreviewPlan): boolean {
    return existsSync(plan.movie) && savedKey(plan.saved) === plan.key;
}

export async function renderPreview(
    plan: PreviewPlan,
    render: (argv: string[], signal: AbortSignal) => Promise<FaceRun>,
    signal: AbortSignal
): Promise<void> {
    writeProject(plan.edit, plan.project);
    const slot = basename(plan.movie, ".mp4");
    const dir = dirname(plan.movie);
    // The renderer refuses a file that is there, and one of a killed service can still write its own.
    const fresh = join(dir, `${slot}.new-${randomUUID().slice(0, 8)}.mp4`);

    try {
        const argv = exportArgv(plan.edit, fresh, previewLook(plan.project));
        const run = await heavyTurn("Clips renders a preview", () => render(argv, signal), { signal });
        const answer = faceAnswer(run, exportAnswerSchema, "export");

        if (!answer.ok) {
            throw new Error(answer.error ?? "the picture of the clip could not be drawn");
        }

        // The player may still show the old file; a rename leaves it the one it opened. The old key goes first, so a run
        // that ends before the new one is written never passes the new picture for the old edit.
        rmSync(plan.saved, { force: true });
        renameSync(fresh, plan.movie);
        writeJsonFile(plan.saved, savedSchema, { version: 1, key: plan.key, spans: plan.spans });
    } finally {
        for (const name of readdirSync(dir).filter((item) => item.startsWith(`${slot}.new`))) {
            unlinkSync(join(dir, name));
        }
    }
}
