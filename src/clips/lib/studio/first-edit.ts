import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { type EditOp, projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { onClip } from "../clip-line";
import { editMark, editMarks } from "../clip-state";
import { type FactOf, saveFacts } from "../facts";
import type { ParamValues } from "../params";
import { saveProposals } from "../proposals";
import { SENSORS } from "../sensors";
import { ensureSounds } from "../sounds";
import { change, planAdd } from "../tune";
import { CAPTION_BAND } from "./drawing";
import { PICTURE } from "./encode";
import { hitOps, hitsOf } from "./hits";
import { colorsOf } from "./paint/colors";
import { phraseLines } from "./phrases";
import type { SaidScene } from "./said-scenes";
import { captionWords, heldTogether } from "./spoken";
import type { StudioVideo } from "./types";

/** Raise it when the first edit of a video changes, so that a build makes it anew. */
export const FIRST_EDIT = 5;
export const CAPTIONS = "acting-captions";
/** In the band that every drawing leaves free. */
const CAPTIONS_AT = { x: 0.5, y: (CAPTION_BAND.from + CAPTION_BAND.to) / 2 / PICTURE.height };
/** A series without its own choice. Heavy letters that stand out from every color. */
const USUAL_STYLE = "clear";
/** One line follows the other without a gap, so a line that fades out would blink. */
const QUICK = { come: "pop", leave: "none" };
/** Under the voice: heard in the pauses, and never in the way of a word. */
const MUSIC = { duck: 0.45, fadeMs: 900 };

/** The words with their times as facts of the clip. A guessed time is marked, so every effect knows it. */
export function wordFacts(scenes: readonly SaidScene[]): FactOf<"word">[] {
    return scenes.flatMap(({ say, sound, placed }) =>
        heldTogether(captionWords(say, sound.words)).map(({ word, start, end }) => ({
            kind: "word" as const,
            fromSec: Math.round((placed.fromUs / 1e6 + start) * 1000) / 1000,
            toSec: Math.round((placed.fromUs / 1e6 + end) * 1000) / 1000,
            text: word,
            estimated: !sound.exact,
        }))
    );
}

/**
 * The lines of the captions as the writer would set them. Only while the times of the words are guesses: with exact ones
 * the style lights up each word, and it needs the words themselves.
 */
export function captionLines(scenes: readonly SaidScene[]): ParamValues {
    if (scenes.some(({ sound }) => sound.exact)) {
        return {};
    }

    const round = (sec: number) => Math.round(sec * 1000) / 1000;
    return {
        lines: scenes.flatMap(({ say, sound, placed }) =>
            phraseLines(heldTogether(captionWords(say, sound.words)), sound.seconds).map(({ text, start, end }) => ({
                fromSec: round(placed.fromUs / 1e6 + start),
                toSec: round(placed.fromUs / 1e6 + end),
                text,
            }))
        ),
    };
}

/** The Studio drew the whole picture itself, so no window asks where the camera of a streamer stands in it. */
const pictureFact = ({ durationSec }: Clip): FactOf<"scene"> => ({
    ...{ kind: "scene", fromSec: 0, toSec: durationSec, camera: null, overlays: [] },
    ...{ sure: 1, ended: "clip-ended" },
});

/** The words of the voice take the place of the ones before; what other sensors found is read again with the next scan. */
export function saveWords(clip: Clip, scenes: readonly SaidScene[]): void {
    const { movie, durationSec } = clip;
    const sensors = SENSORS.filter((sensor) => sensor.id === "words").map((sensor) => ({
        id: sensor.id,
        version: sensor.version,
        input: sensor.stamp?.({ movie, clip }),
    }));
    saveFacts({ version: 1, movie, durationSec, sensors, facts: [pictureFact(clip), ...wordFacts(scenes)] });
}

const musicOps = ({ music, found }: StudioVideo): EditOp[] => {
    const file = found.find((item) => item.id === music?.found)?.file.path;
    return music && file ? [{ op: "music", file, volume: music.volume, ...MUSIC }] : [];
};

/** True when nobody has changed the edit since the Studio wrote it, also when an older version made the mark. */
export const isOwnEdit = async (movie: string, mark: string): Promise<boolean> =>
    editMarks((await openProject(movie)).project).includes(mark);

/**
 * The edit that a new movie starts with: the captions, the music and the sounds, as the same operations and proposals
 * that a person would make. It has no frame, because the movie is upright already: the app draws an upright movie
 * inside a frame at 608 x 1080 and makes it larger again, so every line of a drawing gets soft. From here the clip is like every other one. Answers the mark of this edit.
 */
export const firstEdit = (made: FirstEdit): Promise<string> => onClip(made.clip.movie, () => editNow(made));

interface FirstEdit {
    video: StudioVideo;
    clip: Clip;
    scenes: readonly SaidScene[];
}

async function editNow({ video, clip, scenes }: FirstEdit): Promise<string> {
    const { movie } = clip;
    const durationUs = scenes.at(-1)?.placed.toUs ?? 0;
    writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs, ...PICTURE }));
    saveProposals({ version: 1, movie, proposals: [] });
    saveWords(clip, scenes);
    const ops = [...musicOps(video), ...hitOps(hitsOf(video, scenes))];
    ensureSounds(ops);
    await applyEdit(movie, ops);
    const { look } = video.series;
    const style = { style: look.captions ?? USUAL_STYLE, ...QUICK, "edge-color": colorsOf(look).ink };
    await change(movie, (state) =>
        planAdd(state, CAPTIONS, 0, { place: CAPTIONS_AT, ...style, ...captionLines(scenes) })
    );
    return editMark((await openProject(movie)).project);
}
