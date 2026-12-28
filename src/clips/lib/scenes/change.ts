import type { Clip } from "../clip";
import { onClip } from "../clip-line";
import { proposeForMovie } from "../clip-proposals";
import { openClip } from "../clip-state";
import { isLayout } from "../director";
import { setStage } from "../stage";
import { change, planScenes } from "../tune";
import { planWish, rememberScene, type SceneWish } from "./choose";

/**
 * After a person corrected a fact of the clip: its ideas are new, and a layout that is in the clip is drawn from what is
 * known now. A clip without a layout gets none, and one that he changed in the editor stays as he made it.
 */
export async function followFacts(movie: string): Promise<void> {
    await proposeForMovie(movie);
    const { proposals } = (await openClip(movie)).file;
    const inClip = proposals.filter((item) => isLayout(item.effect) && item.state === "accepted");

    if (inClip.length === 0 || inClip.some((item) => item.changedInEditor || item.apart)) {
        return;
    }

    await change(movie, (state) =>
        planScenes(state, state.file.scenes ?? { choices: [], changes: [] }, { say: "Webcam" })
    );
}

/** Changes the scenes of a clip as one step, and remembers them for its streamer when the wish says so. */
export const changeScenes = (
    clip: Pick<Clip, "movie" | "streamer">,
    wish: SceneWish
): Promise<{ warnings: string[] }> => onClip(clip.movie, () => changeNow(clip, wish));

async function changeNow(
    { movie, streamer }: Pick<Clip, "movie" | "streamer">,
    wish: SceneWish
): Promise<{ warnings: string[] }> {
    if (wish.remember && !streamer) {
        throw new Error("This clip has no streamer to remember it for");
    }

    const before = wish.remember ? setStage((await openClip(movie)).input).scenes : [];
    const { warnings } = await change(movie, (state) => planWish(state, wish));

    if (!wish.remember || !streamer) {
        return { warnings };
    }

    const meant = before.filter((span) => wish.span === "all" || span.id === wish.span);
    const after = setStage((await openClip(movie)).input).scenes;

    for (const { fromSec, toSec } of meant) {
        // A stretch whose border moved has another id now, so it is found again by its middle.
        const middle = (Math.max(fromSec, wish.fromSec ?? 0) + Math.min(toSec, wish.toSec ?? toSec)) / 2;
        const span = after.find((item) => middle >= item.fromSec && middle < item.toSec);

        if (span) {
            rememberScene(streamer, span);
        }
    }

    return { warnings };
}
