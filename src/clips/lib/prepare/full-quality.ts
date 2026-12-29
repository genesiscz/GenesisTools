import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { editPathOf } from "@app/recorder/lib/edit";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { downloadVodPart } from "@app/video/clips/vod";
import { readProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { type Clip, readClip } from "../clip";
import { onClip } from "../clip-line";
import { clipMark, MovieChangedError, SAME_LENGTH_SEC } from "../movie-mark";
import { vodSourceOf } from "../sites";
import { downloadYoutubeSection } from "../youtube";
import { editMark, isTouched } from "./draft-mark";
import { changeDraft, readDraft } from "./state";

/** The seconds of a clip from its recording, in the best picture or in the one that is named ("480p"). */
export async function downloadOwnPart(
    { source }: Clip,
    { dir, quality, signal }: { dir: string; quality?: string; signal?: AbortSignal }
): Promise<string> {
    if (!source.url || source.site === "file") {
        throw new Error("The clip names no recording to load a better picture from");
    }

    const { fromSec, toSec } = source;
    const vod = vodSourceOf(source.url);

    if (vod.site === "youtube") {
        const output = join(dir, "full.mp4");
        const maxHeight = quality ? Number.parseInt(quality, 10) || undefined : undefined;
        await downloadYoutubeSection({ url: source.url, fromSec, toSec, output, maxHeight, signal });
        return output;
    }

    const provider = CLIP_PROVIDERS[vod.site];
    const recording = await provider.fetchVod(vod.id, signal);
    const playback = await provider.vodPlayback({ vod: recording, quality, signal });
    const part = await downloadVodPart({
        vod: recording,
        playback,
        fromSec,
        toSec,
        outDir: dir,
        force: false,
        fetchPlaylist: provider.fetchPlaylist,
        jobs: 4,
        signal,
    });
    return part.output;
}

/** The edit of a movie whose picture has another size now. Its places are shares of the picture, so only the size changes. */
export function fitEdit(movie: string, info: Awaited<ReturnType<typeof probeVideo>>): void {
    const path = editPathOf(movie);

    if (!existsSync(path)) {
        return;
    }

    const edit = readProject(path);
    const width = info.displayWidth || info.width;
    const height = info.displayHeight || info.height;

    if (edit.source.width !== width || edit.source.height !== height) {
        writeProject(path, { ...edit, source: { ...edit.source, width, height } }, edit.updatedBy);
    }
}

/**
 * Puts the best picture of the site in the place of a draft's small one. The facts, the edit and every text stay:
 * their places are shares of the picture. Answers false when the clip has its best picture already.
 */
export async function loadFullQuality(clipId: string, signal?: AbortSignal): Promise<boolean> {
    const draft = readDraft(clipId);

    if (!draft || draft.quality === "full") {
        return false;
    }

    const clip = readClip(clipId);
    const mark = clipMark(clip);
    const dir = mkdtempSync(join(dirname(clip.movie), ".full-"));

    try {
        const full = await downloadOwnPart(clip, { dir, signal });
        const info = await probeVideo({ input: full, hdr: "allow", signal });
        const lengthSec = info.durationUs / 1e6;

        if (Math.abs(lengthSec - clip.durationSec) > SAME_LENGTH_SEC) {
            throw new Error(
                `The better copy is ${lengthSec.toFixed(1)} s long and the clip ${clip.durationSec.toFixed(1)} s, so the edit would not fit it`
            );
        }

        signal?.throwIfAborted();
        await onClip(clip.movie, async () => {
            // A person could change the clip while the picture was loaded.
            if (clipMark(readClip(clipId)) !== mark) {
                throw new MovieChangedError(
                    "The clip changed while its better picture was loaded, so the newer movie stays. Try it again."
                );
            }

            const touched = isTouched(readDraft(clipId) ?? draft, clip.movie);
            renameSync(full, clip.movie);
            fitEdit(clip.movie, info);
            changeDraft(clipId, (now) => ({ quality: "full", left: touched ? now.left : editMark(clip.movie) }));
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }

    return true;
}
