import { existsSync } from "node:fs";
import { join } from "node:path";
import { embedChapters } from "@app/recorder/lib/edit";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import type { ExportSound } from "../export-loudness";
import { movieLoudness } from "../loudness";
import { clipDir } from "../paths";
import { type BuildRequest, buildCompilation, movieOf } from "./build";
import { renderEdit } from "./render-part";
import { readCompilation } from "./store";

export interface WholeExport {
    path: string;
    clipId: string;
    loudness: ExportSound;
}

/**
 * The finished file: the clips in full quality, joined, with everything on them drawn once. It goes where the exports of
 * every clip go, so the check and a post find it there.
 */
export async function exportCompilation(request: Omit<BuildRequest, "quality">): Promise<WholeExport> {
    const { id, signal, deps, progress } = request;
    const { clipId } = await buildCompilation({
        ...{ ...request, quality: "full" },
        progress: (share, say) => progress?.(share * 0.7, say),
    });
    progress?.(0.7, "Drawing the notes and transitions");
    const { full, fps } = formatNamed(readCompilation(id).format);
    const path = join(clipDir(clipId), "exports", `${clipId}.mp4`);
    const edit = projectPathFor(movieOf(id, "full"));
    await heavyTurn(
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
    // Every clip in it was brought to one level already. One gain for all of them would only move the whole.
    const lufs = existsSync(path) ? ((await movieLoudness(path, signal))?.lufs ?? null) : null;
    return { path, clipId, loudness: { from: lufs, to: lufs, note: "Each clip in it is at the same level already" } };
}
