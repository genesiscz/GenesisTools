import { existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { embedChapters } from "@app/recorder/lib/edit";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { noteVersion, planVersion } from "../audience/versions";
import { knownClip } from "../clip";
import type { ExportSound } from "../export-loudness";
import { movieLoudness } from "../loudness";
import { clipDir } from "../paths";
import { type BuildRequest, buildCompilation, clipIdOf, masterOf, movieOf } from "./build";
import { madeOf, noteFinished } from "./made";
import { type BuildMeasured, bytesOf, stopwatch } from "./measure";
import { planParts } from "./parts";
import { renderEdit } from "./render-part";
import { readCompilation } from "./store";

export interface WholeExport {
    path: string;
    clipId: string;
    loudness: ExportSound;
    /** The build in full quality, and then the drawing of everything on it. */
    measured: { build: BuildMeasured; drawSec: number; fileBytes: number };
}

/**
 * The finished file: the clips in full quality, joined, with everything on them drawn once. It goes where the exports of
 * every clip go, so the check and a post find it there.
 */
export async function exportCompilation(request: Omit<BuildRequest, "quality">): Promise<WholeExport> {
    const { id, signal, deps, progress, atLeast, ...rest } = request;
    const plain = { ...rest, id, signal, deps, quality: "full" as const };
    // A level is planned for the clip of the video, and a video that was never built has none yet.
    if (atLeast && !knownClip(clipIdOf(id))) {
        await buildCompilation({ ...plain, progress: (share, say) => progress?.(share * 0.35, say) });
    }

    const own = knownClip(clipIdOf(id));
    const version = atLeast && own ? await planVersion(own, atLeast) : null;
    const before = readCompilation(id);
    const isFinished = version !== null && madeOf(before, await planParts(before)).kind === "finished";
    // Once there is a draft, the editor, the cards and the list show it. An old one would stand there beside the new file.
    const hasDraft = masterOf(before)?.quality === "draft";
    const draftShare = hasDraft ? 0.15 : 0;

    if (hasDraft) {
        await buildCompilation({
            ...{ ...plain, quality: "draft" },
            progress: (share, say) => progress?.(share * draftShare, say),
        });
    }

    const { clipId, measured } = await buildCompilation({
        ...{ ...plain, ...(version ? { atLeast } : {}) },
        progress: (share, say) => progress?.(draftShare + share * (0.7 - draftShare), say),
    });
    progress?.(0.7, "Drawing the notes and transitions");
    const { full, fps } = formatNamed(readCompilation(id).format);
    const finished = join(clipDir(clipId), "exports", `${clipId}.mp4`);
    const path = version?.path ?? finished;
    const edit = projectPathFor(movieOf(id, "full"));
    const clock = stopwatch();
    const draw = () =>
        heavyTurn(
            "Clips makes the file of a video",
            () =>
                renderEdit({
                    ...{ edit, path, size: full, fps },
                    ...{ render: deps.renderExport, signal },
                    finish: async (part) => {
                        await embedChapters({ value: edit, movie: part });
                    },
                }),
            { signal }
        );
    await clock.time("draw", draw);

    if (version) {
        // The video is joined again as its own plan says it, so that the one for the account is only this file.
        await buildCompilation(plain);
        noteVersion(version);

        if (isFinished) {
            // The join above is the same movie again, so the finished file beside it is no older one.
            const now = new Date();
            utimesSync(finished, now, now);
        }
    } else {
        const compilation = readCompilation(id);
        noteFinished(compilation, await planParts(compilation));
    }

    // The file is done, and the video says "Finished" from here on.
    progress?.(0.98, "Listening to how loud it is");
    // Every clip in it was brought to one level already, and one gain for all of them would only move the whole. With
    // music the number of the whole is lower than that of the clips: the quiet moments that hold music count in it.
    // A gain that brought the whole back to the level lifted every voice by 4 dB (measured 2026-12-28), so none is used.
    const lufs = existsSync(path) ? ((await movieLoudness(path, signal))?.lufs ?? null) : null;
    return {
        path,
        clipId,
        measured: { build: measured, drawSec: clock.seconds("draw"), fileBytes: bytesOf([path]) },
        loudness: { from: lufs, to: lufs, note: "Each clip in it is at the same level already" },
    };
}
