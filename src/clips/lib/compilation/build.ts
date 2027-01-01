import { existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import { pushUndo } from "@app/recorder/lib/edit";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { cardsLeadUs } from "@genesiscz/utils/recording-editor/overlays";
import {
    type EditProject,
    outputDurationUs,
    projectPathFor,
    readProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { retimeRecord } from "@genesiscz/utils/recording-editor/retime-source";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import type { Audience } from "../audience/levels";
import { type Clip, changeClip, knownClip, saveClip } from "../clip";
import { onClip } from "../clip-line";
import { VIDEO_CLIP_PREFIX } from "../clip-name";
import { writeMovedWork } from "../moved-work";
import { readProposals } from "../proposals";
import { madeFile } from "../studio/made-files";
import { questionOf, WorkAsks, type WorkQuestion } from "./ask";
import { joinParts } from "./join";
import { topLooks } from "./looks";
import { type BuildMeasured, type Stopwatch, stopwatch } from "./measure";
import { partPath, placeParts, readPart } from "./part-files";
import { withWords } from "./part-words";
import { type PartPlan, planParts, planWhole } from "./parts";
import { planTop, type TopAnswer } from "./plan-top";
import { makePart, type RenderMovie } from "./render-part";
import { writeWholeWords } from "./sound";
import { compilationDir, noteBuilt, readCompilation } from "./store";
import { stretchesOf } from "./top-moves";
import type { PlacedPart } from "./top-write";
import type { Built, BuiltPart, Compilation, Quality } from "./types";

export const clipIdOf = (id: string): string => `${VIDEO_CLIP_PREFIX}${id}`;
export const movieOf = (id: string, quality: Quality): string => compilationDir(id, `${quality}.mp4`);
const topPath = (id: string, quality: Quality): string => projectPathFor(movieOf(id, quality));

export interface BuildRequest {
    id: string;
    quality: Quality;
    /** A person read what is lost. */
    confirmed?: boolean;
    /** What that person read. Without it, what would be lost when the build starts. */
    approved?: Pick<WorkQuestion, "lost" | "touched">;
    /** The level of the account that this movie is for. A clip that is stricter already stays so. */
    atLeast?: Audience;
    /** The entry in front of the person: its part and the ones near it are rendered first. */
    front?: string;
    deps: { renderExport: RenderMovie };
    signal: AbortSignal;
    progress?(share: number, say: string): void;
}

export interface BuildAnswer {
    clipId: string;
    movie: string;
    /** Seconds of the joined movie. */
    seconds: number;
    /** The entries whose part was rendered now, and the ones whose part was there. */
    rendered: string[];
    reused: string[];
    measured: BuildMeasured;
}

const stampOf = (path: string): string | null => {
    const file = statSync(path, { throwIfNoEntry: false });
    return file ? `${file.size}:${Math.round(file.mtimeMs)}` : null;
};

/**
 * The compilation as the edit over the whole says it is: a build that writes now, or one that was cut off while it wrote,
 * has changed the edit or it has not. Reading it writes nothing, because the build may still be at it.
 */
export function settled(id: string): Compilation {
    const now = readCompilation(id);
    const { writing, built } = now;

    if (!writing) {
        return now;
    }

    const path = topPath(id, writing.quality);
    const isWritten = existsSync(path) && readProject(path).revision >= writing.revision;
    return { ...now, writing: null, built: isWritten ? { ...built, [writing.quality]: writing.built } : built };
}

/** The same, saved. Only for somebody who has the line of the clip, so no build writes at this moment. */
function settle(id: string): Compilation {
    const { built, writing } = settled(id);
    return noteBuilt(id, () => ({ built, writing }));
}

/**
 * The one edit over the whole that a person changes. It lies beside the draft; only as long as there is no draft it lies
 * beside the full movie. A build of the other quality gets a copy of it and never writes to it.
 */
export function masterOf({ id, built }: Compilation): { quality: Quality; path: string; built: Built } | null {
    const quality = built.draft ? "draft" : built.full ? "full" : null;
    const own = quality && built[quality];
    const path = quality && topPath(id, quality);
    return quality && own && path && existsSync(path) ? { quality, path, built: own } : null;
}

const sameParts = (a: readonly BuiltPart[], b: readonly BuiltPart[]): boolean =>
    a.length === b.length &&
    a.every(
        ({ entry, key, toSec }, index) => entry === b[index].entry && key === b[index].key && toSec === b[index].toSec
    );

/** The movie of this quality is the one that these parts make. */
export function isJoined({ id, built }: Compilation, quality: Quality, parts: readonly BuiltPart[]): boolean {
    const own = built[quality];
    return own !== undefined && stampOf(movieOf(id, quality)) === own.stamp && sameParts(own.parts, parts);
}

/** The edit over the whole for these parts, with the work of the person moved to them. Nothing is written. */
export function topFor(
    compilation: Compilation,
    { quality, parts, reset }: { quality: Quality; parts: readonly PlacedPart[]; reset?: ReadonlySet<string> }
): TopAnswer {
    const master = masterOf(compilation);
    const size = formatNamed(compilation.format)[quality];
    const edit = master && readProject(master.path);
    return planTop({
        ...{ plan: compilation, parts, reset, looks: topLooks(compilation, edit) },
        movie: { video: movieOf(compilation.id, quality), ...size },
        kept: master && edit && { edit, parts: master.built.parts, planned: master.built.planned },
    });
}

function refuseGone(plans: readonly PartPlan[]): void {
    const gone = plans.filter((plan) => plan.gone !== null);

    if (gone.length > 0) {
        const names = gone.map(({ title, gone: why }) => `${title}: ${why}`).join(" ");
        throw new Error(
            `${names} Take ${gone.length === 1 ? "it" : "them"} out of the video, or bring ${gone.length === 1 ? "it" : "them"} back.`
        );
    }

    if (plans.length === 0) {
        throw new Error("There is no clip in this video yet, so there is nothing to build");
    }
}

/** What a build would lose of the work of a person. Nothing is rendered and nothing changes. */
export async function planBuild(id: string, quality: Quality): Promise<{ clipId: string; ask: WorkQuestion | null }> {
    const compilation = settled(id);
    const plans = await planParts(compilation);
    refuseGone(plans);
    const parts = placeParts(id, quality, planWhole(compilation, plans), formatNamed(compilation.format).fps);
    return { clipId: clipIdOf(id), ask: questionOf(topFor(compilation, { quality, parts })) };
}

/** The clip that this video is from now on. Who is in it and whose voices are heard comes from its entries. */
function saveWhole(
    compilation: Compilation,
    { quality, edit }: { quality: Quality; edit: EditProject },
    plans: readonly PartPlan[]
): Clip {
    const id = clipIdOf(compilation.id);
    const known = knownClip(id);
    const clips = plans.flatMap(({ clip }) => (clip ? [clip] : []));
    const only = <T>(values: readonly T[]): T | null => (new Set(values).size === 1 ? (values[0] ?? null) : null);
    const durationSec = edit.source.durationUs / 1e6;
    const voices = clips.flatMap((clip) => [...clip.voices, ...(madeFile(clip.movie)?.voices ?? [])]);
    const named = new Map(
        voices.map(({ provider, model, name }) => [`${provider}/${model}/${name}`, { provider, model, name }])
    );
    return saveClip({
        ...{ version: 1, id, title: compilation.title, durationSec, candidateId: null },
        streamer: only(clips.map((clip) => clip.streamer)),
        language: only(clips.map((clip) => clip.language)),
        movie: movieOf(compilation.id, quality),
        // An older app leaves out a clip whose origin it does not know.
        source: { site: "file", url: null, fromSec: 0, toSec: durationSec, startedAt: null, chat: null },
        createdAt: known?.createdAt ?? new Date().toISOString(),
        origin: { kind: "compilation", compilation: compilation.id },
        voices: [...named.values()],
    });
}

const bare = ({ title: _title, lines: _lines, ...part }: PlacedPart): BuiltPart => part;
const sameEdit = (a: EditProject, b: EditProject): boolean =>
    Bun.deepEquals({ ...a, revision: 0, updatedBy: undefined }, { ...b, revision: 0, updatedBy: undefined });

/** A yes counts for what the person saw: everything that would go now was in it. */
export function isCovered(ask: WorkQuestion, seen: Pick<WorkQuestion, "lost" | "touched">): boolean {
    const within = (now: readonly string[], then: readonly string[]) => {
        const left = [...then];
        return now.every((item) => {
            const at = left.indexOf(item);
            return at >= 0 && left.splice(at, 1).length > 0;
        });
    };
    return within(ask.lost, seen.lost) && within(ask.touched, seen.touched);
}

/** The revision of the edit over the whole, so a change of it during a render is noticed. */
const masterRevision = (compilation: Compilation): number | null => {
    const master = masterOf(compilation);
    return master ? readProject(master.path).revision : null;
};

/** Joins the parts and lays the edit over the whole. */
async function writeWhole({
    request: { id, quality, signal },
    yes,
    seenRevision,
    format,
    parts,
    plans,
    clock,
}: {
    request: BuildRequest;
    clock: Stopwatch;
    /** What a person said yes to; null when nobody did. */
    yes: Pick<WorkQuestion, "lost" | "touched"> | null;
    seenRevision: number | null;
    /** The shape that the parts were rendered in. */
    format: string;
    parts: PlacedPart[];
    plans: readonly PartPlan[];
}): Promise<Clip> {
    const movie = movieOf(id, quality);
    const path = topPath(id, quality);
    const { fps } = formatNamed(format);
    const isThere = isJoined(settled(id), quality, parts);
    const fresh = isThere ? null : `${movie}.new.mp4`;

    if (fresh) {
        const files = parts.map(({ key, fromSec, toSec }) => ({
            path: partPath(id, quality, key),
            frames: Math.round((toSec - fromSec) * fps),
            hasSound: readPart(id, quality, key)?.hasSound ?? false,
        }));
        await clock.time("join", () => joinParts({ parts: files, fps, path: fresh, signal }));
    }

    const write = async () => {
        // Somebody may have worked on the plan or on the whole while the parts were rendered.
        const now = settle(id);
        const master = masterOf(now);
        const top = topFor({ ...now, format }, { quality, parts: withWords(now, parts) });
        const ask = questionOf(top);

        if (ask && !(yes && masterRevision(now) === seenRevision && isCovered(ask, yes))) {
            throw new WorkAsks(ask);
        }

        const isCopy = quality === "full" && master?.quality === "draft";
        const record: Built = {
            ...{ movie, stamp: stampOf(fresh ?? movie) ?? "", parts: parts.map(bare), planned: top.planned },
            ...{ format, at: new Date().toISOString() },
        };

        if (fresh) {
            // The jump of writeMovedWork: with it the edit says that it has the places of the new movie.
            const revision = top.edit.revision + 2;
            noteBuilt(id, () => ({ writing: isCopy ? null : { quality, revision, built: record } }));
            renameSync(fresh, movie);
        }

        if (isCopy) {
            writeProject(path, top.edit, "plan");
        } else if (fresh || master?.quality !== quality) {
            const file = master && readProposals(movieOf(id, master.quality));
            const moved = file && retimeRecord(file, stretchesOf(master.built.parts, parts));
            writeMovedWork({ movie, edit: top.edit, proposals: moved ?? null });
        } else {
            replaceTop(path, readProject(path), top.edit);
        }

        noteBuilt(id, ({ built }) => ({ writing: null, built: { ...built, [quality]: record } }));
        writeWholeWords(movie, parts, plans);
        const shown = isCopy
            ? { quality: master.quality, edit: readProject(master.path) }
            : { quality, edit: top.edit };
        return saveWhole(now, shown, plans);
    };

    try {
        return await clock.time("write", () => onClip(movie, write));
    } finally {
        // A question stops the build after the join.
        if (fresh && existsSync(fresh)) {
            unlinkSync(fresh);
        }
    }
}

/** The new edit in the place of the old one over the same movie, as one step of the editor's own undo. */
function replaceTop(path: string, before: EditProject, edit: EditProject): void {
    if (sameEdit(before, edit)) {
        return;
    }

    const { revision } = writeProject(path, { ...edit, revision: before.revision }, "plan");
    pushUndo({ editPath: path, before, afterRevision: revision, ops: ["compilation"] });
}

/** The plans by their distance from the entry in front. An entry that is not there changes nothing. */
export function nearestFirst<T extends { entry: { id: string } }>(plans: readonly T[], front: string | undefined): T[] {
    const at = plans.findIndex(({ entry }) => entry.id === front);

    if (at < 0) {
        return [...plans];
    }

    return plans
        .map((plan, index) => ({ plan, away: Math.abs(index - at) }))
        .sort((a, b) => a.away - b.away)
        .map(({ plan }) => plan);
}

const BUILD_WAIT_MS = 5_000;

/**
 * Renders the clips that changed, joins all of them and lays the edit over the whole. A clip that did not change, a new
 * order, a note and a transition render nothing.
 */
export function buildCompilation(request: BuildRequest): Promise<BuildAnswer> {
    const { id, quality, confirmed = false, approved, atLeast, front, deps, signal, progress } = request;
    const work = async (): Promise<BuildAnswer> => {
        const compilation = settled(id);
        const clips = await planParts(compilation, atLeast);
        refuseGone(clips);
        const plans = planWhole(compilation, clips);
        const format = formatNamed(compilation.format);
        const seenRevision = masterRevision(compilation);
        const ask = questionOf(topFor(compilation, { quality, parts: placeParts(id, quality, plans, format.fps) }));
        const yes = confirmed ? (approved ?? ask ?? { lost: [], touched: [] }) : null;

        // Before the first picture is rendered, so that nobody waits for a question.
        if (ask && !(yes && isCovered(ask, yes))) {
            throw new WorkAsks(ask);
        }

        const clock = stopwatch();
        const rendered: string[] = [];

        for (const [done, plan] of nearestFirst(plans, front).entries()) {
            const place = clips.indexOf(plan) + 1;
            const what = plan.card
                ? `Drawing the card "${plan.title}"`
                : `Clip ${place} of ${clips.length}: ${plan.title}`;
            progress?.(done / (plans.length + 1), what);
            const make = () =>
                makePart({
                    ...{ id, quality, format: format.id, lufs: compilation.loudness.lufs, plan, signal },
                    render: deps.renderExport,
                });
            const isThere = readPart(id, quality, plan.key) !== null;
            const { isNew } = isThere ? await make() : await clock.time("parts", make);

            if (isNew && !plan.card) {
                rendered.push(plan.entry.id);
            }
        }

        progress?.(plans.length / (plans.length + 1), "Joining the clips");
        const parts = placeParts(id, quality, plans, format.fps);
        const clip = await writeWhole({ request, yes, seenRevision, format: format.id, parts, plans, clock });
        const movie = movieOf(id, quality);
        return {
            ...{ clipId: clip.id, movie, seconds: parts.at(-1)?.toSec ?? 0, rendered },
            reused: clips.map(({ entry }) => entry.id).filter((entry) => !rendered.includes(entry)),
            measured: clock.measured({ parts: parts.map(({ key }) => partPath(id, quality, key)), movie }),
        };
    };
    return withFileLock(`${compilationDir(id, "build")}.lock`, work, { timeoutMs: BUILD_WAIT_MS, signal }).catch(
        (error: unknown) => {
            throw error instanceof LockTimeoutError
                ? new Error("This video is being built already.", { cause: error })
                : error;
        }
    );
}

/**
 * Lays the plan over the movie that is there, after a change that needs no new movie. The edit in the editor shows it at
 * once. Without a movie there is nothing to do.
 */
export function layPlan(id: string, reset?: ReadonlySet<string>): Promise<void> {
    const work = async () => {
        const compilation = settle(id);
        const master = masterOf(compilation);

        if (!master) {
            return;
        }

        const { quality, path, built } = master;
        // The movie keeps its shape until the next build, also when the plan has another one.
        const plan = { ...compilation, format: built.format };
        const { edit, planned } = topFor(plan, { quality, parts: withWords(plan, built.parts), reset });
        replaceTop(path, readProject(path), edit);
        noteBuilt(id, ({ built: all }) => ({ built: { ...all, [quality]: { ...built, planned } } }));

        if (knownClip(clipIdOf(id))) {
            changeClip(clipIdOf(id), () => ({ title: compilation.title }));
        }
    };
    return onClip(movieOf(id, masterOf(settled(id))?.quality ?? "draft"), work);
}

/** Seconds of the finished file: what plays of the movie, and its two cards. */
export const finishedSec = (edit: EditProject): number =>
    (cardsLeadUs(edit) + outputDurationUs(edit)) / 1e6 + (edit.cards?.end?.seconds ?? 0);
