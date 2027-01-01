import { existsSync } from "node:fs";
import type { MediaOrder } from "@genesiscz/utils/ai/media/order";
import { readRef } from "@genesiscz/utils/ai/media/store";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { CaptionSegment, CaptionTranscript } from "../captions";
import { sourceNames } from "./cited";
import { FPS, type PlacedScene, placeScenes } from "./layout";
import { contentOf } from "./made-files";
import type { Need } from "./needs";
import { picturesOf, type ShotPlan } from "./shots";
import { type SceneSound, sceneSound } from "./sound";
import { captionWords, voiceNeed, wordStarts } from "./spoken";
import type { StudioScene, StudioVideo } from "./types";

/** The sentences with their voices, at their places, and what is seen while each one is said. */
export interface SaidScene {
    say: string;
    sound: SceneSound;
    placed: PlacedScene;
}

const orderOf = (needs: readonly Need[], scene: string, part: string): MediaOrder | null =>
    needs.find((need) => need.scene === scene && need.part === part && need.state === "have")?.order ?? null;

/**
 * The file with the voice of a sentence. An own recording wins, as long as it speaks these words. Either file has to be the
 * one that was recorded or ordered: other bytes under the same name could be any voice.
 */
function voiceOf(scene: StudioScene, needs: readonly Need[]) {
    const own = voiceNeed(scene);

    if (own.is === "own") {
        readRef(own);
        return { path: own.path, words: null };
    }

    const order = orderOf(needs, scene.id, "voice");

    if (!order?.file) {
        const why = needs.find((need) => need.scene === scene.id && need.part === "voice")?.why;
        throw new Error(
            `The sentence ${scene.id} has no voice yet${why ? `: ${why}` : ""}. Make it first: ${toolCommand("clips studio make")}`
        );
    }

    readRef(order.file);
    return { path: order.file.path, words: order.words };
}

export async function saidScenes(
    video: StudioVideo,
    needs: readonly Need[],
    { keepPlaces, signal }: { keepPlaces: boolean; signal?: AbortSignal }
): Promise<SaidScene[]> {
    const sounds: SceneSound[] = [];

    for (const scene of video.scenes) {
        sounds.push(await sceneSound({ scene, language: video.series.language, ...voiceOf(scene, needs), signal }));
    }

    const placed = placeScenes(
        video.scenes.map(({ id, say, shots }, index) => {
            const sound = sounds[index];
            const starts = wordStarts(say, sound?.words ?? []);
            return {
                id,
                seconds: sound?.seconds ?? 0,
                words: sound?.words ?? [],
                shots: shots.map((shot) => ({ id: shot.id, atSec: starts[shot.fromWord] ?? 0 })),
            };
        }),
        // Only an edit that a hand changed has something to lose when a sentence moves.
        keepPlaces ? video.built?.scenes : undefined
    );
    return video.scenes.flatMap(({ say }, index) => {
        const [sound, place] = [sounds[index], placed[index]];
        return sound && place ? [{ say, sound, placed: place }] : [];
    });
}

/**
 * Every file that somebody chose has to be the one that he chose. A film, a found picture or a music under the same name can
 * be another one by now, and nobody has seen or heard that one.
 */
export function checkFiles({ scenes, found, music }: StudioVideo): void {
    const used = new Set(scenes.flatMap(({ shots }) => shots.flatMap(({ see }) => picturesOf(see))));
    const films = scenes.flatMap(({ shots }) => shots.flatMap(({ see }) => (see.from === "movie" ? [see] : [])));
    const files = [
        ...scenes.flatMap(({ spoken }) =>
            spoken ? [{ what: "own recording", path: spoken.path, sha: spoken.sha }] : []
        ),
        ...films.map(({ path, sha }) => ({ what: "film", path, sha })),
        ...found
            .filter(({ id }) => used.has(id) || id === music?.found)
            .map(({ kind, title, file }) => ({ what: `${kind} "${title}"`, ...file })),
    ];

    for (const { what, path, sha } of files) {
        if (!existsSync(path)) {
            throw new Error(`The ${what} is not there any more: ${path}`);
        }

        if (contentOf(path) !== sha) {
            throw new Error(
                `The ${what} is another file now than the one that was put in. Put it in again and look at it.`
            );
        }
    }
}

/** When each written word of a sentence begins, in seconds of one of its shots. */
export function wordsOfShot({ say, sound, placed }: SaidScene, shot: number): number[] {
    const before = (placed.shots[shot]?.fromFrame ?? 0) / FPS - placed.fromUs / 1e6;
    return wordStarts(say, sound.words).map((start) => start - before);
}

export function plansOf(video: StudioVideo, scenes: readonly SaidScene[], needs: readonly Need[]): ShotPlan[] {
    const { colors } = video.series.look;
    const sources = sourceNames(video);
    return video.scenes.flatMap((scene, index) =>
        scene.shots.map(({ id, see }, shot): ShotPlan => {
            const part = see.from === "motion" ? `${id}/motion` : `${id}/picture`;
            const made =
                see.from === "made" || see.from === "motion" ? (orderOf(needs, scene.id, part)?.file ?? null) : null;

            if ((see.from === "made" || see.from === "motion") && !made) {
                throw new Error(`The picture of ${scene.id}/${id} is not made yet`);
            }

            const said = scenes[index];
            return {
                see,
                frames: said?.placed.shots[shot]?.frames ?? 0,
                colors,
                language: video.series.language,
                found: video.found,
                made,
                sources,
                words: said ? wordsOfShot(said, shot) : [],
            };
        })
    );
}

/**
 * The words of the movie, as the tool writes them for a downloaded clip. A word stands in it only with the time that an
 * engine named; a guess is left to the editor, which makes the same one and marks it.
 */
export function transcriptOf(video: StudioVideo, scenes: readonly SaidScene[]): CaptionTranscript {
    const round = (sec: number) => Math.round(sec * 1000) / 1000;
    const segments = scenes.map(({ say, sound, placed }): CaptionSegment => {
        const from = placed.fromUs / 1e6;
        const words = sound.exact
            ? captionWords(say, sound.words).map(({ word, start, end }) => ({
                  word,
                  start: round(from + start),
                  end: round(from + end),
              }))
            : null;
        return { text: say, start: round(from), end: round(from + sound.seconds), ...(words ? { words } : {}) };
    });
    return {
        text: scenes.map(({ say }) => say).join(" "),
        segments,
        language: video.series.language,
        duration: round((scenes.at(-1)?.placed.toUs ?? 0) / 1e6),
    };
}
