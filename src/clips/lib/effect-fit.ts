import { statSync } from "node:fs";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { type Clip, listClips } from "./clip";
import { decisionOf } from "./clip-decision";
import { openClip } from "./clip-state";
import { whereItComes } from "./explain";
import { readFacts } from "./facts";
import { clipsDir, factsPathFor, proposalsPathFor } from "./paths";
import { type Stage, setStage } from "./stage";
import { effectOf } from "./tune";

/** What the stage of a clip is made of. When none of these files changed, it is the same stage. */
const filesOf = ({ movie, streamer }: Clip): string[] => [
    factsPathFor(movie),
    proposalsPathFor(movie),
    projectPathFor(movie),
    clipsDir("effects.json"),
    clipsDir("taste.json"),
    ...(streamer ? [clipsDir("streamers", `${streamer}.json`)] : []),
];
const MOST_CLIPS = 300;
/** The page asks for each of about sixty effects, and a stage takes longer than all of its answers. */
const known = new Map<string, { stamp: string; stage: Stage | null }>();

/** Null: nobody has looked at the clip yet. */
async function stageOf(clip: Clip): Promise<Stage | null> {
    const stamp = filesOf(clip)
        .map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0)
        .join(" ");
    const saved = known.get(clip.id);

    if (saved?.stamp === stamp) {
        return saved.stage;
    }

    const stage = readFacts(clip.movie) ? setStage((await openClip(clip.movie)).input) : null;

    if (known.size >= MOST_CLIPS) {
        known.clear();
    }

    known.set(clip.id, { stamp, stage });
    return stage;
}

/**
 * In how many of his clips an effect comes by itself. It reads what the scans saved and scans nothing. An effect that is
 * off is counted as if it was on, because the number helps to decide just that.
 */
export async function effectFit(id: string): Promise<{ fits: number; of: number; unknown: number }> {
    const effect = effectOf(id);
    const clips = listClips().filter((clip) => decisionOf(clip)?.is !== "dropped");
    let [fits, of] = [0, 0];

    for (const clip of clips) {
        const stage = await stageOf(clip);
        of += stage ? 1 : 0;
        fits += stage && whereItComes(effect, stage).some(({ state }) => state === "came") ? 1 : 0;
    }

    return { fits, of, unknown: clips.length - of };
}
