import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { FRAME_FORMATS, formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { cardsLeadUs } from "@genesiscz/utils/recording-editor/overlays";
import {
    clipOutputUs,
    type EditProject,
    outputDurationUs,
    readProject,
} from "@genesiscz/utils/recording-editor/project";
import { knownClip } from "../clip";
import { clipName } from "../clip-name";
import { clipDir } from "../paths";
import { readDraft } from "../prepare/state";
import type { CompilationDetail, CompilationEntry, CompilationRow } from "../service/areas/compilation/protocol";
import { clipIdOf, finishedSec, isJoined, masterOf, movieOf, settled, topFor } from "./build";
import { captionsOf } from "./captions";
import { isClipPart } from "./cards";
import { type ChapterPart, type Chapters, chaptersOf } from "./chapters";
import { faceFilesOf } from "./face-now";
import { NOTE_FIELDS } from "./fields";
import { hasFinished, madeOf } from "./made";
import { partPoster, placeParts, readPart } from "./part-files";
import { type PartPlan, planParts, planWhole } from "./parts";
import type { ByHand } from "./plan-top";
import { partState } from "./render-part";
import { compilationRows, isNamed, stepNames } from "./store";
import { ITEMS } from "./top-items";
import type { PlacedPart } from "./top-write";
import { type Built, type Compilation, noteOf, planSchema, type Quality, transitionOf } from "./types";

/** A compilation as the window, the command line and an agent read it. Nothing here renders or changes anything. */

/** What a job does with it now, for a service that has jobs. */
export interface WorkNow {
    jobId: string | null;
    failed: boolean;
}
export const NO_WORK: WorkNow = { jobId: null, failed: false };

/** A picture of the clip in the shape of this video, or the one of the clip itself until it was rendered. */
function posterOf(id: string, clipId: string, key: string): string | null {
    const own = partPoster(id, key);
    const poster = own ?? readDraft(clipId)?.poster;
    return poster && existsSync(poster) ? poster : null;
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
const round = (sec: number) => Math.round(sec * 1000) / 1000;

/** Where each part plays in the finished file, with the cuts that a person made. */
export function finishedParts(edit: EditProject, parts: readonly PlacedPart[]): ChapterPart[] {
    let at = cardsLeadUs(edit) / 1e6;
    return parts.flatMap(({ entry, title, fromSec, toSec }) => {
        const pieces = edit.clips.filter(
            ({ fromUs }) => fromUs >= Math.round(fromSec * 1e6) && fromUs < Math.round(toSec * 1e6)
        );
        const start = at;
        at += pieces.reduce((sum, piece) => sum + clipOutputUs(piece), 0) / 1e6;
        return pieces.length > 0 ? [{ entry, title, fromSec: round(start), toSec: round(at) }] : [];
    });
}

interface Whole {
    compilation: Compilation;
    plans: PartPlan[];
    parts: PlacedPart[];
    edit: EditProject | null;
    byHand: ByHand[];
    /** The clips only. */
    finished: ChapterPart[];
    /** The preview shows this plan. */
    isNow: boolean;
}

/** The plan as a build would make it now. */
async function wholeOf(id: string): Promise<Whole> {
    const compilation = settled(id);
    const plans = await planParts(compilation);
    const there = plans.filter((plan) => plan.edit !== null);
    const quality = masterOf(compilation)?.quality ?? "draft";
    const parts = placeParts(id, quality, planWhole(compilation, there), formatNamed(compilation.format).fps);
    const top = there.length > 0 ? topFor(compilation, { quality, parts }) : null;
    return {
        ...{ compilation, plans, parts, edit: top?.edit ?? null, byHand: top?.byHand ?? [] },
        finished: top ? finishedParts(top.edit, parts).filter(isClipPart) : [],
        isNow: there.length === plans.length && isJoined(compilation, quality, parts),
    };
}

function stateOf({ compilation, isNow }: Pick<Whole, "compilation" | "isNow">, work: WorkNow): CompilationRow["state"] {
    if (work.jobId) {
        return "working";
    }

    if (compilation.entries.length === 0) {
        return "empty";
    }

    return work.failed ? "failed" : !masterOf(compilation) ? "plan" : isNow ? "ready" : "stale";
}

function toRender(id: string, quality: Quality, plans: readonly PartPlan[]): CompilationDetail["toRender"][Quality] {
    const keys = new Set<string>();
    const open = plans.filter(({ edit, key }) => {
        const isNew = edit !== null && !keys.has(key) && !readPart(id, quality, key);
        keys.add(key);
        return isNew;
    });
    const seconds = round(open.reduce((sum, plan) => sum + plan.seconds, 0));
    const verb = open.length === 1 ? "is" : "are";
    return {
        ...{ parts: open.length, seconds },
        say:
            open.length === 0
                ? "Nothing is to be rendered."
                : `${plural(open.length, "clip")} ${verb} to be rendered, ${Math.round(seconds)} s of video.`,
    };
}

function entryView(whole: Whole, plan: PartPlan, index: number, chapters: Chapters): CompilationEntry {
    const { compilation, byHand, finished, edit } = whole;
    const { id } = compilation;
    const { entry, clip, key, lines, played } = plan;
    const isHis = (item: string) => byHand.some((row) => row.item === item);
    const place = finished.find((part) => part.entry === entry.id);
    // `finished` has the playable entries only, so the earlier ones are taken from the plan.
    const earlier = new Set(whole.plans.slice(0, index).map((item) => item.entry.id));
    const before = finished.findLast((part) => earlier.has(part.entry));
    const part = (quality: Quality) =>
        readPart(id, quality, key) ? "have" : (partState(id, quality, key) ?? "to-make");
    const chosen = transitionOf(compilation, entry);
    const look = edit?.transitions?.looks?.[chosen.look];
    const chapter = chapters.chapters.find((row) => row.entry === entry.id);
    return {
        ...entry,
        clip: {
            ...{ title: clip ? clipName(clip).text : plan.title, streamer: plan.streamer, gone: plan.gone },
            ...{ poster: posterOf(id, entry.clipId, key), durationSec: round(plan.wholeSec) },
        },
        playsSec: place ? round(place.toSec - place.fromSec) : round(plan.seconds),
        startsSec: place?.fromSec ?? before?.toSec ?? 0,
        played: { fromSec: round(played.fromSec), toSec: round(played.toSec) },
        face: plan.face,
        part: { draft: part("draft"), full: part("full") },
        shows: {
            note: { ...noteOf(compilation, entry), filled: lines, byHand: isHis(ITEMS.note(entry.id).id) },
            transition:
                index === 0
                    ? null
                    : { look: chosen.look, ms: chosen.ms ?? look?.ms ?? 0, byHand: isHis(ITEMS.join(entry.id).id) },
            captions: { ...captionsOf(compilation, entry), state: plan.captions },
            music: plan.music,
        },
        chapter: chapter ? { atSec: chapter.atSec, title: chapter.title } : null,
    };
}

export async function compilationDetail(id: string, work: WorkNow = NO_WORK): Promise<CompilationDetail> {
    const whole = await wholeOf(id);
    const { compilation, plans, edit, byHand, finished } = whole;
    const chapters = chaptersOf(finished);
    const { version, createdAt, updatedAt } = compilation;
    return {
        compilation: { ...planSchema.parse(compilation), version, id, createdAt, updatedAt },
        named: isNamed(compilation.title),
        state: stateOf(whole, work),
        made: madeOf(compilation, plans),
        clipId: knownClip(clipIdOf(id)) ? clipIdOf(id) : null,
        durationSec: edit ? round(finishedSec(edit)) : 0,
        entries: plans.map((plan, index) => entryView(whole, plan, index, chapters)),
        toRender: { draft: toRender(id, "draft", plans), full: toRender(id, "full", plans) },
        byHand,
        chapters: shownChapters(chapters),
        ...stepNames(compilation),
        jobId: work.jobId,
    };
}

export const shownChapters = ({ chapters, text, why }: Chapters): CompilationDetail["chapters"] => ({
    chapters: chapters.map(({ atSec, title }) => ({ atSec, title })),
    ...{ text, why },
});

export const chaptersNow = async (id: string): Promise<CompilationDetail["chapters"]> =>
    shownChapters(chaptersOf((await wholeOf(id)).finished));

/**
 * Whether nothing that decides the preview was written after it was built: then the list needs no look at every clip.
 * A later write of the same content costs that look and nothing else, so the list and the page can never disagree.
 */
function untouched(compilation: Compilation, built: Built): boolean {
    const at = Date.parse(built.at);
    const format = formatNamed(compilation.format);
    const ids = built.parts.filter(isClipPart).map(({ entry }) => entry);
    const entries = compilation.entries.map(({ id }) => id);

    if (!Bun.deepEquals(ids, entries) || Date.parse(compilation.updatedAt) > at) {
        return false;
    }

    return compilation.entries.every(({ clipId }) => {
        const clip = knownClip(clipId);
        const files = clip ? [clip.movie, join(clipDir(clipId), "clip.json"), ...faceFilesOf(clip, format.id)] : [];
        return clip !== null && files.every((path) => (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) <= at);
    });
}

/**
 * The keys of the clips for `made`, without a render plan where the record of the last build answers: it is the plan
 * itself while nothing was written after it, and the last thing that was planned while a job draws the video.
 */
async function savedPlans(
    compilation: Compilation,
    master: ReturnType<typeof masterOf>
): Promise<{ entry: { id: string }; key: string }[]> {
    if (master) {
        return master.built.parts.filter(isClipPart).map(({ entry, key }) => ({ entry: { id: entry }, key }));
    }

    // A finished file without a movie of the parts: only the plan can say what is in the video now.
    return hasFinished(compilation.id) ? planParts(compilation) : [];
}

/** The list. The state is the one of the page of the video: every look that can change it is the same one. */
export async function compilationList(workOf: (id: string) => WorkNow = () => NO_WORK): Promise<CompilationRow[]> {
    const rows = compilationRows().flatMap((row) => (row.ok ? [row.value] : []));
    return mapPool({
        items: rows,
        jobs: 1,
        task: async (compilation): Promise<CompilationRow> => {
            const { id, title, format, entries, updatedAt } = compilation;
            const master = masterOf(compilation);
            const work = workOf(id);
            const isKnown = master !== null && untouched(compilation, master.built);
            const whole = isKnown || master === null || work.jobId ? null : await wholeOf(id);
            const isNow = isKnown || whole?.isNow === true;
            const [first] = entries;
            return {
                ...{ id, title, format, entries: entries.length, updatedAt },
                durationSec: master ? round(finishedSec(readProject(master.path))) : 0,
                state: stateOf({ compilation, isNow }, work),
                made: madeOf(compilation, whole?.plans ?? (await savedPlans(compilation, master))),
                poster: first ? posterOf(id, first.clipId, master?.built.parts.find(isClipPart)?.key ?? "") : null,
                clipId: master && existsSync(movieOf(id, master.quality)) ? clipIdOf(id) : null,
            };
        },
    });
}

export const formatsAndFields = () => ({
    formats: FRAME_FORMATS.map(({ id, title, full }) => ({ id, title, full })),
    fields: NOTE_FIELDS.map(({ id, title }) => ({ id, title })),
});

/** How long the movie plays with the cuts of a person. */
export const wholeSec = (edit: EditProject): number => round(outputDurationUs(edit) / 1e6);
