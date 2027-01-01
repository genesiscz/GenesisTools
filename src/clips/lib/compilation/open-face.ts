import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { type Clip, knownClip, readClip } from "../clip";
import { onClip } from "../clip-line";
import { faceEditPath } from "../paths";
import { readProposals } from "../proposals";
import { readFaceFile, savedFace, saveFaceRecord } from "./face-files";
import { captionsBack, decidedHere, hasCaptionsHere } from "./face-list";
import { chooseInFace, settleFace } from "./face-steps";
import type { FaceKind } from "./parts";
import { readCompilation } from "./store";
import type { Compilation } from "./types";

/** The video that a person comes from says how the captions of the clip look in this shape. */
const rememberVideo = (clip: Clip, format: FrameFormat, video: { id: string; entry: string }): Promise<void> =>
    onClip(clip.movie, async () => {
        const saved = await savedFace(clip.id, format.id);
        const before = readFaceFile(clip.id, format.id)?.video;

        if (saved && (before?.id !== video.id || before.entry !== video.entry)) {
            saveFaceRecord(clip.id, format.id, saved.record, video);
        }
    });

/**
 * A style that a video chooses for one of its clips takes the place of the captions that somebody chose for that clip in this
 * shape before. The newest choice wins, wherever it was made.
 */
export async function videoCaptionsWin({ entries, format: formatId }: Compilation, entryId: string): Promise<void> {
    const clip = knownClip(entries.find(({ id }) => id === entryId)?.clipId ?? "");
    const own = clip ? readProposals(faceEditPath(clip.id, formatId)) : undefined;
    const record = clip ? readFaceFile(clip.id, formatId) : undefined;

    if (clip && record && own && hasCaptionsHere(decidedHere(own, record), own)) {
        await chooseInFace(clip, formatNamed(formatId), "Captions of the video", (now) => captionsBack(now, true));
    }
}

/** The edit file of one clip in the shape of a compilation, for the editor. */
export async function openFace(
    id: string,
    entryId: string
): Promise<{ clipId: string; format: string; edit: string; face: FaceKind }> {
    const { entries, format: formatId } = readCompilation(id);
    const entry = entries.find((item) => item.id === entryId);

    if (!entry) {
        throw new Error(`No entry ${entryId} in this video`);
    }

    const clip = readClip(entry.clipId);
    const format = formatNamed(formatId);
    await settleFace(clip, format);
    await rememberVideo(clip, format, { id, entry: entryId });
    const { path, kind } = await settleFace(clip, format);
    return { clipId: clip.id, format: format.id, edit: path, face: kind };
}
