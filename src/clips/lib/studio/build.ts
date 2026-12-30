import { existsSync } from "node:fs";
import { join } from "node:path";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { type Clip, type ClipInput, listClips, readClip, saveClip } from "../clip";
import { clipDir, transcriptPathFor } from "../paths";
import { isMadeSound } from "../sounds";
import { videoNeeds } from "./check";
import { joinMovie } from "./encode";
import { editStateOf, partsOfBuild } from "./extras";
import { FIRST_EDIT, firstEdit, isOwnEdit } from "./first-edit";
import { type HandEdit, keepHandEdit, moveHandEdit, questionOf } from "./hand-edit";
import { FPS } from "./layout";
import { contentOf, madeFile, noteMade, type Part } from "./made-files";
import type { Need, OrderDoor } from "./needs";
import { usedVoice } from "./post-rules";
import { checkFiles, plansOf, type SaidScene, saidScenes, transcriptOf } from "./said-scenes";
import { scriptKey } from "./script-key";
import { type RenderedShot, renderShot, type ShotPlan, shotKey } from "./shots";
import { mixSounds } from "./sound";
import { changeVideo, readVideo, studioDir } from "./store";
import type { StudioVideo, UsedVoice } from "./types";

export const clipIdOf = (video: Pick<StudioVideo, "id">) => `studio-${video.id}`;
export const movieOf = (video: Pick<StudioVideo, "id">) => join(clipDir(clipIdOf(video)), "movie.mp4");
/** The mark of an edit that belongs to a person from now on. No edit has it, so the next build does not write over it. */
const BY_HAND = "";

export interface BuildRequest {
    videoId: string;
    door: OrderDoor;
    signal?: AbortSignal;
    progress?(fraction: number, message: string): void;
    /** A person read what moves and what is lost in the edit that he changed. */
    confirmed?: boolean;
    /** The `reviewed` of the plan that he read: the yes counts only while a build would still do exactly that. */
    reviewed?: string;
}

export interface BuildAnswer {
    video: StudioVideo;
    clip: Clip;
    seconds: number;
    /** How many parts were drawn now; the others were there. */
    drawn: number;
    parts: number;
    /** False: the movie was up to date already. */
    isNew: boolean;
}

export type BuildQuestion = Pick<HandEdit, "movedSec" | "lost" | "touched"> & { question: string };

/** Something of the work of a person would move or go, and nobody has said yes to that. */
export class HandEditAsks extends Error {
    constructor(readonly ask: BuildQuestion) {
        super(ask.question);
        this.name = "HandEditAsks";
    }
}

interface Prepared {
    video: StudioVideo;
    clip: ClipInput;
    scenes: SaidScene[];
    plans: ShotPlan[];
    /** Of everything that is seen and heard, so that nothing is built twice. */
    key: string;
    isBuilt: boolean;
    voices: UsedVoice[];
    /** What is in it beside the sentences. */
    parts: Part[];
    /** The edit of a person on the new movie; null while the edit is still the one that the Studio made. */
    hand: HandEdit | null;
    ask: BuildQuestion | null;
}

/** The voices that this movie speaks with, from the orders that made them. An own recording is none of a service. */
function voicesIn(needs: readonly Need[]): UsedVoice[] {
    const orders = needs.flatMap(({ part, order }) => (part === "voice" && order ? [order] : []));
    const all = orders.map(({ provider, model, ask }) => usedVoice({ provider, model, name: ask.voice ?? "" }));
    const nameOf = (voice: UsedVoice) => [voice.provider, voice.model, voice.name].join("/");
    return [...new Map(all.map((voice) => [nameOf(voice), voice])).values()];
}

const CUT_OFF: BuildQuestion = {
    movedSec: 0,
    lost: [],
    touched: [],
    question:
        "The last build was cut off while it wrote the edit, so the edit is made anew. What somebody changed in it since then is lost.",
};

async function prepare({ videoId, door, signal }: BuildRequest): Promise<Prepared> {
    const video = readVideo(videoId);

    if (video.scenes.length === 0) {
        throw new Error("There is no sentence yet, so there is nothing to build");
    }

    const { built, building, found, music, series } = video;
    const movie = movieOf(video);
    const hasEdit = existsSync(projectPathFor(movie));
    const isOther = built !== null && hasEdit && !(await isOwnEdit(movie, built.edit));
    // A build of the Studio's own edit that was cut off left half an edit of its own there, and no work of a person.
    const isHalf = isOther && building?.ownEdit === true;
    const byHand = isOther && !isHalf;
    checkFiles(video);
    const needs = videoNeeds(video, door, "draft");
    const scenes = await saidScenes(video, needs, { keepPlaces: byHand, signal });
    const plans = plansOf(video, scenes, needs);
    const said = scenes.map(({ say, sound, placed }, index) => [
        say,
        video.scenes[index]?.spoken?.sha,
        sound.path,
        sound.fromSec,
        sound.seconds,
        placed.fromUs,
        placed.toUs,
    ]);
    const song = music && { ...music, sha: found.find(({ id }) => id === music.found)?.file.sha };
    const key = hashOf([plans.map(shotKey), said, song, series.look.captions, FIRST_EDIT, FPS]);
    // The movie itself has to be the one of this build: a build that was cut off can leave another one under its name.
    const isBuilt = building === null && built?.key === key && hasEdit && madeFile(movie)?.build === key;
    const hand = byHand && !isBuilt ? await moveHandEdit({ movie, before: built.scenes, scenes }) : null;
    const ask = isHalf ? CUT_OFF : askOf(hand);
    const inIt = { voices: voicesIn(needs), parts: partsOfBuild(video, needs) };
    return { video, clip: clipFor(video, scenes), scenes, plans, key, isBuilt, ...inIt, hand, ask };
}

/** The state of the edit that the Studio wrote. Every file in it is one of ours, or one that this build looked at. */
async function ownEditState({ clip, parts }: Prepared): Promise<string> {
    const { state, files } = await editStateOf(clip.movie);
    const known = new Set(parts.map(({ sha }) => sha));
    const other = files.find((path) => !isMadeSound(path) && !known.has(contentOf(path)));

    if (other) {
        throw new Error(`The sound ${other} was exchanged while the video was built. Build it again.`);
    }

    return state;
}

function askOf(hand: HandEdit | null): BuildQuestion | null {
    const question = hand && questionOf(hand);
    return hand && question ? { movedSec: hand.movedSec, lost: hand.lost, touched: hand.touched, question } : null;
}

/** Names one question with the script and the sounds that it was asked about. */
const reviewedKey = ({ key, ask }: Pick<Prepared, "key" | "ask">): string => hashOf([key, ask]);

/** What a build would do to the edit of a person. Nothing is made and nothing changes. */
export async function planBuild(
    request: BuildRequest
): Promise<{ video: StudioVideo; clipId: string; ask: BuildQuestion | null; reviewed: string }> {
    const prepared = await prepare(request);
    const { video, clip, ask } = prepared;
    return { video, clipId: clip.id, ask, reviewed: reviewedKey(prepared) };
}

async function writeMovie(
    { video, clip, scenes, plans, key, voices, parts: beside, hand }: Prepared,
    { signal, progress }: BuildRequest
): Promise<RenderedShot[]> {
    const parts: RenderedShot[] = [];

    for (const [index, plan] of plans.entries()) {
        progress?.(index / (plans.length + 1), `Picture ${index + 1} of ${plans.length}`);
        parts.push(await renderShot({ plan, dir: studioDir(video.id, "parts"), signal }));
    }

    progress?.(plans.length / (plans.length + 1), "Voices and movie");
    const sounds = scenes.map((scene) => scene.sound);
    const placed = scenes.map((scene) => scene.placed);
    const sound = await mixSounds({ sounds, placed, path: studioDir(video.id, "voice.wav"), signal });
    await joinMovie({
        parts: parts.map((part) => part.path),
        sound,
        list: studioDir(video.id, "parts.txt"),
        path: clip.movie,
        signal,
        // From here on the old record says nothing about the movie. Whatever dies now, nobody takes this movie for it.
        before: async (part) => {
            const building = { key, at: new Date().toISOString(), ownEdit: hand === null };
            await changeVideo(video.id, { change: (now) => ({ ...now, building }) });
            const made = { is: "movie" as const, build: key, voices, edited: false, parts: beside };
            noteMade({ video: video.id, sha: contentOf(part), ...made });
        },
    });
    atomicWriteFileSync(transcriptPathFor(clip.movie), `${SafeJSON.stringify(transcriptOf(video, scenes), null, 2)}\n`);
    return parts;
}

/** Joins the voices and the pictures to the movie of a clip. Only what changed is made again. */
export function buildVideo(request: BuildRequest): Promise<BuildAnswer> {
    const { videoId, confirmed = false, reviewed } = request;
    return withFileLock(`${studioDir(videoId, "build")}.lock`, async () => {
        const prepared = await prepare(request);
        const { video, clip, scenes, plans, key, isBuilt, voices, hand, ask } = prepared;
        const script = scriptKey(video);

        if (isBuilt) {
            const { built } = video;
            // Something changed that makes no other movie, as another name for a sentence that he speaks himself.
            const isSame = !built || built.script === script;
            const now = {
                change: (saved: StudioVideo) => ({ ...saved, built: built && { ...built, script, voices } }),
            };
            return {
                video: isSame ? video : await changeVideo(videoId, now),
                clip: readClip(clip.id),
                seconds: clip.durationSec,
                drawn: 0,
                parts: plans.length,
                isNew: false,
            };
        }

        if (ask && (!confirmed || (reviewed !== undefined && reviewed !== reviewedKey(prepared)))) {
            throw new HandEditAsks(ask);
        }

        const parts = await writeMovie(prepared, request);
        const made = saveClip(clip);

        if (hand) {
            await keepHandEdit({ video, clip: made, scenes, hand });
        }

        const edit = hand ? BY_HAND : await firstEdit({ video, clip: made, scenes });
        const editState = hand ? null : await ownEditState(prepared);
        const built = {
            clipId: clip.id,
            key,
            script,
            edit,
            editState,
            voices,
            scenes: scenes.map(({ say, placed: { id, fromUs, toUs } }) => ({ id, fromUs, toUs, say })),
        };
        const saved = await changeVideo(videoId, { change: (now) => ({ ...now, built, building: null }) });
        return {
            video: saved,
            clip: made,
            seconds: clip.durationSec,
            drawn: parts.filter((part) => part.isNew).length,
            parts: parts.length,
            isNew: true,
        };
    });
}

function clipFor(video: StudioVideo, scenes: readonly SaidScene[]): ClipInput {
    const id = clipIdOf(video);
    const durationSec = (scenes.at(-1)?.placed.toUs ?? 0) / 1e6;
    const known = listClips().find((clip) => clip.id === id);
    return {
        version: 1,
        id,
        title: video.question,
        streamer: null,
        language: video.series.language,
        movie: movieOf(video),
        durationSec,
        // An older service leaves out a clip whose site it does not know.
        source: { site: "file", url: null, fromSec: 0, toSec: durationSec, startedAt: null, chat: null },
        candidateId: null,
        createdAt: known?.createdAt ?? new Date().toISOString(),
        origin: { kind: "studio", video: video.id },
    };
}
