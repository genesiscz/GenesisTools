import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { Clip } from "../clip";
import { fileMemory } from "../file-memory";
import { clipDir, clipsDir, stepsPathFor } from "../paths";
import { captionsOf } from "./captions";
import { type ClipMusicState, withClipMusic } from "./clip-music";
import { type Dress, type FaceNow, faceFilesOf, faceNow } from "./face-now";

/**
 * The face of a clip as a part of a video needs it, remembered until a file that decides it changes. One answer about a
 * video asks for every clip in it, and sixty clips took 1.6 s again after every change of one word.
 */

interface Asked extends Pick<FaceNow, "kind" | "edit" | "captions"> {
    music: ClipMusicState;
}

const MOST_CLIPS = 400;
/** One memory for each shape and each choice of the video, because all of them change the clip in it. */
const memories = new Map<string, ReturnType<typeof fileMemory<Promise<Asked>>>>();

function filesOf(clip: Clip, format: string): string[] {
    return [
        ...faceFilesOf(clip, format),
        clip.movie,
        stepsPathFor(clip.movie),
        toolDataDir("styles", "library.json"),
        clipsDir("caption-styles.json"),
    ];
}

/** Nothing of the answer may be changed by the caller: the same one goes out until the files change. */
export function faceForPart(clip: Clip, format: FrameFormat, dress: Dress): Promise<Asked> {
    const { style } = captionsOf(dress.plan, dress.entry);
    const level = `${dress.plan.audience ?? ""} ${dress.atLeast ?? ""}`;
    const { clipMusic } = dress.plan;
    const name = `${format.id} ${style} ${dress.entry.captions !== null} ${level} ${clipMusic}`;
    const memory = memories.get(name) ?? fileMemory<Promise<Asked>>(MOST_CLIPS);
    memories.set(name, memory);
    const made = () => {
        const face = faceNow(clip, format, dress).then(async ({ kind, captions, edit }) => ({
            ...{ kind, captions },
            ...(await withClipMusic(clip, edit, clipMusic)),
        }));
        // What failed once is tried again the next time.
        face.catch(() => memories.delete(name));
        return face;
    };
    return memory(`${clipDir(clip.id)}/clip.json`, made, filesOf(clip, format.id)) ?? made();
}
