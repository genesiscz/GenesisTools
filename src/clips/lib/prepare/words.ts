import { existsSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { decisionOf } from "../clip-decision";
import { savedClip } from "../cut";
import { transcriptPathFor } from "../paths";
import { plainLength } from "../plain-length";
import type { MissingWords, PrepareFile } from "./state";
import { transcribeWork } from "./transcribe-work";

export { transcribeWork };

/** The clips of a source that nobody dropped and that have no words, as one question; null when there is none. */
export function missingWords({ source, clips }: PrepareFile): MissingWords | null {
    const missing = clips.flatMap(({ clipId }) => {
        const clip = clipId ? savedClip(clipId) : null;
        return clip && decisionOf(clip)?.is !== "dropped" && !existsSync(transcriptPathFor(clip.movie)) ? [clip] : [];
    });

    if (missing.length === 0) {
        return null;
    }

    const soundSec = missing.reduce((sum, clip) => sum + clip.durationSec, 0);
    return {
        clips: missing.length,
        soundSec: Math.round(soundSec),
        workSec: transcribeWork(soundSec, missing.length),
        command: toolCommand(`clips prepare --words ${source.id} --transcribe`),
    };
}

/** "5 clips, 4 min 10 s of sound, about 40 s of work" */
export function wordsQuestion({ clips, soundSec, workSec }: MissingWords): string {
    return `${clips} ${clips === 1 ? "clip" : "clips"}, ${plainLength(soundSec)} of sound, about ${plainLength(workSec)} of work`;
}

/** What several sources lack, as one question. */
export const missingTogether = (all: readonly MissingWords[]): MissingWords => ({
    clips: all.reduce((sum, { clips }) => sum + clips, 0),
    soundSec: all.reduce((sum, { soundSec }) => sum + soundSec, 0),
    workSec: all.reduce((sum, { workSec }) => sum + workSec, 0),
    command: all.map(({ command }) => command).join(" && "),
});
