import { existsSync } from "node:fs";
import { voicesHeardIn } from "@genesiscz/utils/ai/media/voice-prints";
import { z } from "zod";
import { draftOf, makerOfChoice } from "../who";
import { movieOf } from "./build";
import { proofOf } from "./check";
import { drawingNamed } from "./drawings";
import { extrasNow } from "./extras";
import { contentOf } from "./made-files";
import { changeScript } from "./orders";
import { judgeStands, proofKey } from "./proof";
import { withCuesApart } from "./spoken";
import { changeVideo, readVideo, sourceText } from "./store";
import { type StudioScene, type StudioVideo, seriesSchema, studioSceneSchema, studioVideoSchema } from "./types";

/** A sentence as a writer gives it. The yes of a person is no field of it: only `giveVerdict` writes one. */
export const sceneInputSchema = studioSceneSchema
    .omit({ verdict: true })
    .extend({
        sayAs: z.string().nullable().default(null),
        spoken: studioSceneSchema.shape.spoken.default(null),
        claims: studioSceneSchema.shape.claims.default([]),
        picked: studioSceneSchema.shape.picked.default({}),
    })
    .strict();

/** What a person, a window or an agent may write. Everything that is left out stays as it is. */
export const scriptChangeSchema = z
    .object({
        question: z.string().min(1).optional(),
        /** All sentences in their order. */
        scenes: z.array(sceneInputSchema).optional(),
        facts: studioVideoSchema.shape.facts.optional(),
        music: studioVideoSchema.shape.music.optional(),
        look: seriesSchema.shape.look.partial().optional(),
        voice: seriesSchema.shape.voice.partial().optional(),
        /** Who makes the made pictures and the movements of this video: choices of who.get. Null: nobody. */
        makers: z
            .object({ picture: z.string().nullable().optional(), motion: z.string().nullable().optional() })
            .strict()
            .optional(),
    })
    .strict();
export type ScriptChange = z.input<typeof scriptChangeSchema>;

type Recording = NonNullable<StudioScene["spoken"]>;

/** The word of a person about this very file and these words, from an earlier change of the script. */
function saidBefore({ path, sha, of }: Recording, before: readonly StudioScene[]): Recording | undefined {
    return before
        .flatMap(({ spoken }) => spoken ?? [])
        .find((old) => old.path === path && old.sha === sha && old.of === of);
}

/** The recordings of this change that nobody has called his own voice yet. */
export function newRecordings(change: ScriptChange, { scenes }: Pick<StudioVideo, "scenes">): string[] {
    // A script that does not fit is refused by setScript, with its reason.
    return (scriptChangeSchema.safeParse(change).data?.scenes ?? []).flatMap(({ spoken }) =>
        spoken && saidBefore(spoken, scenes)?.by !== "person" ? [spoken.path] : []
    );
}

function recordingOf(
    spoken: StudioScene["spoken"],
    before: readonly StudioScene[],
    isPerson: () => boolean
): StudioScene["spoken"] {
    if (!spoken) {
        return null;
    }

    const old = saidBefore(spoken, before);

    // Who said it is never read from the change itself.
    if (old?.by === "person" || isPerson()) {
        return { ...spoken, by: "person" };
    }

    throw new Error(
        'Only a person may say that a recording is his own voice. Leave "spoken" out, and the voice of the series speaks the sentence.'
    );
}

/** A film is known by its content. The caller names only its place, whatever he says about the content. */
function withContent(shot: StudioScene["shots"][number]): StudioScene["shots"][number] {
    const { see } = shot;

    if (see.from !== "movie") {
        return shot;
    }

    if (!existsSync(see.path)) {
        throw new Error(`There is no film ${see.path}`);
    }

    return { ...shot, see: { ...see, sha: contentOf(see.path) } };
}

/** The voice of a program is no recording of his own, also when he says so: he may have got the file from somebody. */
async function refuseMadeVoices(recordings: readonly string[]): Promise<void> {
    for (const path of recordings.filter((item) => existsSync(item))) {
        const [voice] = await voicesHeardIn(path);

        if (voice) {
            const name = [voice.name, voice.provider].filter(Boolean).join(", ");
            throw new Error(
                `This recording is a voice that a program made here (${name}), and no voice of a person: ${path}`
            );
        }
    }
}

function checkedScenes(
    scenes: readonly Omit<StudioScene, "verdict">[],
    before: readonly StudioScene[],
    isPerson: () => boolean
): StudioScene[] {
    const names = scenes.map(({ id }) => id);
    const twice = names.find((id, index) => names.indexOf(id) !== index);

    if (twice) {
        throw new Error(`Two sentences have the id ${twice}`);
    }

    for (const { id, say, shots } of scenes) {
        const words = say.split(/\s+/).filter(Boolean).length;

        for (const [index, { fromWord, see, id: shot }] of shots.entries()) {
            const last = shots[index - 1]?.fromWord ?? -1;

            if (fromWord >= words || fromWord <= last || (index === 0 && fromWord !== 0)) {
                throw new Error(
                    `${id}/${shot}: fromWord ${fromWord} does not fit. The first shot begins at word 0, each other one at a later word, and the sentence has ${words} words`
                );
            }

            if (see.from === "drawing") {
                const { success, error } = drawingNamed(see.drawing).values.safeParse(see.values);

                if (!success) {
                    const [issue] = error.issues;
                    throw new Error(
                        `${id}/${shot}: the drawing ${see.drawing} does not take these values: ${issue?.path.join(".")} ${issue?.message}`
                    );
                }
            }
        }
    }

    // The old yes comes along. It names the words it was given for, so it ends by itself when they changed.
    return scenes.map((scene) => ({
        ...scene,
        shots: scene.shots.map(withContent),
        spoken: recordingOf(scene.spoken, before, isPerson),
        verdict: before.find(({ id }) => id === scene.id)?.verdict ?? null,
    }));
}

const isMade = ({ see }: StudioScene["shots"][number]) => see.from === "made" || see.from === "motion";

/** A shot that a service makes and that was not one before. */
const addsMadePicture = (before: readonly StudioScene[], after: readonly StudioScene[]) =>
    after.some((scene) => {
        const old = before.find((item) => item.id === scene.id);
        return scene.shots.some(
            (shot) => isMade(shot) && !old?.shots.some((item) => item.id === shot.id && isMade(item))
        );
    });

/** A movement is tried small first, so its draft is the same maker at the smallest size. */
async function makersOf(wanted: { picture?: string | null; motion?: string | null } | undefined) {
    const picture = wanted?.picture && (await makerOfChoice("pictures", wanted.picture));
    const motion = wanted?.motion && (await makerOfChoice("motion", wanted.motion));
    return {
        ...(wanted?.picture === undefined ? {} : { picture: picture || null }),
        ...(wanted?.motion === undefined ? {} : { motion: motion || null, motionDraft: draftOf(motion || null) }),
    };
}

/** One change of the script, on the revision that the writer read. */
export async function setScript({
    videoId,
    revision,
    change,
    isPerson = () => false,
}: {
    videoId: string;
    revision: number;
    change: ScriptChange;
    /** Asked only for a recording that is new here: whether a person makes this change. */
    isPerson?: () => boolean;
}): Promise<StudioVideo> {
    const { success, data, error } = scriptChangeSchema.safeParse(change);

    if (!success) {
        const [issue] = error.issues;
        throw new Error(`The script does not fit at ${issue?.path.join(".") || "the top"}: ${issue?.message}`);
    }

    const { scenes, look, voice, makers, ...plain } = data;
    await refuseMadeVoices(newRecordings(change, readVideo(videoId)));
    const chosen = await makersOf(makers);
    return changeScript(videoId, {
        revision,
        change: (video) => {
            const next = scenes ? checkedScenes(scenes.map(withCuesApart), video.scenes, isPerson) : video.scenes;

            if (video.series.rules.madePictures === "never" && addsMadePicture(video.scenes, next)) {
                throw new Error("This kind of video takes no made pictures. Take a drawing or a photo.");
            }

            return {
                ...video,
                ...plain,
                scenes: next,
                series: {
                    ...video.series,
                    look: { ...video.series.look, ...look },
                    voice: { ...video.series.voice, ...voice },
                    makers: { ...video.series.makers, ...chosen },
                },
            };
        },
    });
}

/** The sentence, its voice, its pictures or its pages are others than the ones that were read. */
export class OtherWords extends Error {
    constructor() {
        super("This sentence changed since you read it. Read it again, and then say yes.");
        this.name = "OtherWords";
    }
}

/**
 * The yes or no to one sentence as it was read. A judge has to show the passage that he read. Whoever calls this with
 * "person" has seen a person say it: a click in the window or an answer at a terminal.
 */
export function giveVerdict({
    videoId,
    scene: sceneId,
    key,
    holds,
    by,
    quote = null,
}: {
    videoId: string;
    scene: string;
    /** The `key` of the check that he had before his eyes. A yes lands only on that, a no on whatever stands there. */
    key: string;
    holds: boolean;
    by: "judge" | "person";
    quote?: string | null;
}): Promise<StudioVideo> {
    return changeScript(videoId, {
        change: (video) => {
            const scene = video.scenes.find(({ id }) => id === sceneId);

            if (!scene) {
                throw new Error(`The video has no sentence ${sceneId}`);
            }

            const now = proofKey(proofOf(video, scene));

            if (holds && key !== now) {
                throw new OtherWords();
            }

            if (
                holds &&
                !judgeStands(
                    { by, quote },
                    video.sources.map(({ sha }) => sourceText(videoId, sha))
                )
            ) {
                throw new Error("A judge has to quote the passage of a source that he read. This one is in no source.");
            }

            const verdict = { key: now, by, holds, quote };
            return { ...video, scenes: video.scenes.map((item) => (item === scene ? { ...item, verdict } : item)) };
        },
    });
}

/**
 * The yes of a person to everything in the movie beside its sentences: the music, the made pictures and what somebody changed
 * in the edit. `key` names what he watched, so another music that came meanwhile gets no yes.
 */
export async function acceptExtras({ videoId, key }: { videoId: string; key: string }): Promise<StudioVideo> {
    const video = readVideo(videoId);
    const extras = await extrasNow(video, movieOf(video));

    if (extras?.key !== key) {
        throw new Error("The movie changed since you watched it. Watch it again, and then say yes.");
    }

    return acceptContent({ videoId, key, what: extras.parts.join(", ") });
}

/** The same for a file that the Studio does not know any more, as one that another program encoded again. */
export const acceptContent = ({ videoId, key, what }: { videoId: string; key: string; what: string }) =>
    changeVideo(videoId, {
        change: (now) => ({
            ...now,
            accepted: [...now.accepted.filter((item) => item.key !== key), { key, what, at: new Date().toISOString() }],
        }),
    });

/** Another take of a part than the newest one. */
export function pickTake({
    videoId,
    scene,
    part,
    orderId,
}: {
    videoId: string;
    scene: string;
    part: string;
    orderId: string;
}): Promise<StudioVideo> {
    return changeScript(videoId, {
        change: (video) => ({
            ...video,
            scenes: video.scenes.map((item) =>
                item.id === scene ? { ...item, picked: { ...item.picked, [part]: orderId } } : item
            ),
        }),
    });
}
