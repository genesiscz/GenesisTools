import { existsSync } from "node:fs";
import { computeEdit, openProject } from "@app/recorder/lib/edit";
import { logger } from "@genesiscz/utils/logger";
import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { type EditProject, type EditTextNote, projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { atLevel, type LevelWish } from "../audience/at-level";
import type { Audience } from "../audience/levels";
import { CAPTIONS as CAPTION_EFFECT } from "../caption-choice";
import type { Clip } from "../clip";
import { CLIP_FORMAT, clipFormat } from "../clip-format";
import { type ClipState, openClip, reconciled, stateOf } from "../clip-state";
import { portraitFrame } from "../effects/portrait";
import { fileMemory } from "../file-memory";
import { CAPTION_EFFECTS } from "../look";
import {
    clipsDir,
    faceEditPath,
    factsPathFor,
    pairPathFor,
    proposalsPathFor,
    streamerPath,
    transcriptPathFor,
} from "../paths";
import { type ProposalsFile, readProposals } from "../proposals";
import { toldPathFor } from "../reader/told";
import { type Captioned, type CaptionState, captioned, withoutCaptions } from "./captions";
import { type Directed, directFace } from "./direct";
import { faceRecordPath, readFaceFile, type SavedFace, savedFace } from "./face-files";
import { alongOf, captionsAlong, type Decided, decidedHere, hasCaptionsHere, listOfShape } from "./face-list";
import type { FaceRecord } from "./face-record";
import { CANVAS, type DerivedFace, deriveFace, type HomeEdit, lowCaptions } from "./faces";
import type { FaceKind } from "./parts";
import { readCompilation } from "./store";
import type { Entry, Plan } from "./types";

const { log } = logger.scoped("clips-shape");

/** The clip's own edit and list, or the ones that it would have on another level. */
export interface Home extends HomeEdit {
    list: ProposalsFile | undefined;
    /** The clip on that level. Absent: it is as it is saved. */
    at?: ClipState;
}

function captionIds({ proposals, made = {} }: Pick<ProposalsFile, "proposals" | "made">): Set<string> {
    const written = proposals.filter(({ effect, state }) => state === "accepted" && CAPTION_EFFECTS.has(effect));
    return new Set(
        written.flatMap(({ id }) => (made[id] ?? []).flatMap((item) => (item.kind === "text" ? [item.id] : [])))
    );
}

/** The clip's own edit. A clip that nobody edited yet is upright, as every place shows it. */
export async function homeOf(clip: Clip): Promise<Home> {
    const { project, fresh } = await openProject(clip.movie);
    const edit = fresh ? (await computeEdit({ project, ops: [portraitFrame()], fresh: true })).project : project;
    // After an undo in the editor the saved list is the one of the step before.
    const list = readProposals(clip.movie) && reconciled(clip.movie, project);
    return { edit, captions: list ? captionIds(list) : new Set(), list };
}

/** What a video wants of a clip in it: the style of its words, and who may watch it. */
export interface Dress {
    plan: Plan;
    entry: Entry;
    /** The level of the account that the video goes to. */
    atLeast?: Audience;
}

const levels = new Map<string, ReturnType<typeof fileMemory<Promise<Home>>>>();
const keyOfLevel = ({ audience, atLeast }: LevelWish) => `${audience ?? ""} ${atLeast ?? ""}`.trim();

/** The clip on another level, or as it is when nothing would change. */
export function homeAt(clip: Clip, home: Home, wish: LevelWish): Promise<Home> {
    const key = keyOfLevel(wish);

    if (key === "") {
        return Promise.resolve(home);
    }

    const made = async (): Promise<Home> => {
        const at = await atLevel(clip, home, wish);
        return at ? { edit: at.edit, captions: captionIds(at.file), list: at.file, at } : home;
    };
    const memory = levels.get(key) ?? fileMemory<Promise<Home>>(MOST_CLIPS);
    levels.set(key, memory);
    const path = factsPathFor(clip.movie);
    // A clip that nobody scanned has no words that anybody knows.
    return memory(path, made, faceFilesOf(clip)) ?? Promise.resolve(home);
}

/** The video that a person came from: what he changes in this shape he sees as that video shows it. */
function dressOf({ id }: Clip, format: string): Dress | undefined {
    const { video } = readFaceFile(id, format) ?? {};

    try {
        const plan = video && readCompilation(video.id);
        const entry = plan?.entries.find((item) => item.id === video?.entry && item.clipId === id);
        // What is hidden follows the clip here, because on this page he turns the clip's own words over.
        return plan && entry && plan.format === format ? { plan: { ...plan, audience: null }, entry } : undefined;
    } catch (error) {
        // The video is gone, so the clip shows its own captions again.
        log.debug({ error, clip: id, video: video?.id }, "the video of a shape cannot be read");
        return undefined;
    }
}

export interface FaceNow {
    kind: FaceKind;
    edit: EditProject;
    captions: CaptionState;
    /** Null for the clip's own shape. */
    derived: DerivedFace | null;
    /** Null for a shape without a layout, and for a clip that nobody looked at. */
    directed: Directed | null;
    /** The list of this shape, and what it took over. Null for the clip's own shape. */
    list: { file: ProposalsFile; record: FaceRecord } | null;
}

/** A page asks for every clip of a video again and again, and one answer reads and plans for a tenth of a second. */
const MOST_CLIPS = 200;
const memories = new Map<string, ReturnType<typeof fileMemory<Promise<Directed | null>>>>();

/** What decides how a clip looks in a shape, or in its own one. A change of one of these files makes a new answer. */
export function faceFilesOf({ id, movie, source, streamer }: Clip, format?: string): string[] {
    const path = format && faceEditPath(id, format);
    const own = path ? [path, proposalsPathFor(path), faceRecordPath(id, format)] : [];
    const his = streamer ? [streamerPath(streamer)] : [];
    const settings = ["config.json", "taste.json"].map((name) => clipsDir(name));
    return [
        ...[projectPathFor(movie), proposalsPathFor(movie), factsPathFor(movie), pairPathFor(movie)],
        ...[
            toldPathFor(movie),
            transcriptPathFor(movie),
            ...(source.chat ? [source.chat] : []),
            ...own,
            ...his,
            ...settings,
        ],
    ];
}

/** What the director puts on the canvas of a clip in this shape. */
function directedNow(
    clip: Clip,
    format: FrameFormat,
    { home, own, decided, level }: { home: Home; own: ProposalsFile | undefined; decided: Decided; level: string }
): Promise<Directed | null> {
    const key = `${format.id} ${level}`;
    const memory = memories.get(key) ?? fileMemory<Promise<Directed | null>>(MOST_CLIPS);
    memories.set(key, memory);
    const made = () => {
        const path = faceEditPath(clip.id, format.id);
        const directed = directFace({
            ...{ path, format, own, decided, base: deriveFace(home, null, format).edit },
            home,
        });
        // What failed once is tried again the next time.
        directed.catch(() => memories.delete(key));
        return directed;
    };
    const isScanned = existsSync(factsPathFor(clip.movie));
    return isScanned ? (memory(clip.movie, made, faceFilesOf(clip, format.id)) ?? made()) : Promise.resolve(null);
}

const NOTHING: Pick<FaceRecord, "follows" | "out"> = { follows: {}, out: [] };
const largest = (texts: readonly EditTextNote[]) => Math.max(0, ...texts.map(({ size }) => size));

/** The effect that wrote the captions, with their places in this shape. */
function captionEffect({ home, proposal }: Captioned, list: ProposalsFile | undefined, texts: readonly EditTextNote[]) {
    const own =
        proposal ?? list?.proposals.find((item) => item.state === "accepted" && CAPTION_EFFECTS.has(item.effect));

    if (!own || texts.length === 0) {
        return [];
    }

    const before = largest((home.edit.texts ?? []).filter(({ id }) => home.captions.has(id)));
    const along = captionsAlong(own, texts, before > 0 ? largest(texts) / before : 1);
    return [own.effect === CAPTION_EFFECT ? along : { ...along, values: undefined }];
}

/** The edit of a clip in a shape as it is now, and where it comes from. Nothing is written. */
export async function faceNow(clip: Clip, format: FrameFormat, asked?: Dress): Promise<FaceNow> {
    const dress = asked ?? dressOf(clip, format.id);
    const wish: LevelWish = { audience: dress?.plan.audience ?? null, atLeast: dress?.atLeast };
    const plain = await homeAt(clip, await homeOf(clip), wish);
    const level = plain.at ? keyOfLevel(wish) : "";
    const dressed: Captioned = dress
        ? await captioned(clip, plain, { ...dress, level })
        : { home: plain, state: plain.captions.size > 0 ? "own" : "none" };
    const { home, state } = dressed;

    if (clipFormat(home.edit).id === format.id) {
        // They were planned for an upright picture, so in every other one they get the place that the other clips have.
        const isMoved = state === "in-style" && format.id !== CLIP_FORMAT;
        const others = (home.edit.texts ?? []).filter(({ id }) => !home.captions.has(id));
        const edit = isMoved ? { ...home.edit, texts: [...others, ...lowCaptions(home, format)] } : home.edit;
        return { kind: "own", edit, captions: state, derived: null, directed: null, list: null };
    }

    return inShape(clip, format, { plain, dressed, level, saved: await savedFace(clip.id, format.id) });
}

async function inShape(
    clip: Clip,
    format: FrameFormat,
    {
        plain,
        dressed,
        saved,
        level,
    }: {
        plain: Home;
        dressed: Captioned;
        saved: SavedFace | null;
        /** Empty: the clip as it is. */
        level: string;
    }
): Promise<FaceNow> {
    const movie = faceEditPath(clip.id, format.id);
    const { list } = plain;
    const own = saved ? reconciled(movie, saved.edit) : undefined;
    const decided = decidedHere(own, saved?.record ?? NOTHING);
    const isBare = hasCaptionsHere(decided, own);
    const home = isBare ? withoutCaptions(dressed.home) : dressed.home;
    const directed = await directedNow(clip, format, {
        home: isBare ? { ...plain, ...withoutCaptions(plain) } : plain,
        ...{ own, decided, level },
    });
    const { captions: _captions, ...wrote } = saved?.wrote ?? {};
    // The clip's captions go out of this shape, and that is no change of them.
    const face = saved && isBare ? { ...saved, wrote } : saved;
    const derived = deriveFace(home, face, format, directed ?? undefined);
    const isHis = derived.byHand.includes(CANVAS.title);
    const texts = (derived.edit.texts ?? []).filter(({ id }) => derived.captions.includes(id));
    const { file, follows, out } = listOfShape({
        ...{ movie, own, decided },
        laid: isHis ? null : (directed?.file ?? { proposals: decided.here, made: own?.made }),
        along: [...(list ? alongOf(list) : []), ...captionEffect(dressed, list, texts)],
    });
    return {
        kind: derived.byHand.length > 0 ? "by-hand" : "derived",
        ...{ edit: derived.edit, derived, directed },
        // Captions that somebody chose in this shape are no style of the video any more.
        captions: !isBare ? dressed.state : own?.look?.captions === false ? "none" : "by-hand",
        list: { file, record: { wrote: { ...derived.wrote }, captions: [...derived.captions], follows, out } },
    };
}

/** A clip in a shape as a state to look at: its scenes, its layouts, its list. Nothing is written. */
export async function faceState(clip: Clip, format: FrameFormat): Promise<ClipState> {
    const { edit, list } = await faceNow(clip, format);
    return list ? stateOf({ movie: faceEditPath(clip.id, format.id), edit, file: list.file }) : openClip(clip.movie);
}
