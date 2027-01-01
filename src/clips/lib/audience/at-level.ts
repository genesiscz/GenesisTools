import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { afterPlan, type ClipState, planOps, stateOf } from "../clip-state";
import { type ProposalsFile, proposalsFileSchema } from "../proposals";
import { withSteadyIds } from "../steady-ids";
import { type Audience, stricter } from "./levels";
import { planAudience } from "./plan";

/** Which level a clip gets somewhere else than on its own page. */
export interface LevelWish {
    /** The level of a video for all of its clips. Null: each one keeps its own. */
    audience: Audience | null;
    /** The level that an account asks for: a clip that is stricter already stays so. */
    atLeast?: Audience;
}

export const levelFor = (own: Audience, { audience, atLeast }: LevelWish): Audience =>
    atLeast ? stricter(audience ?? own, atLeast) : (audience ?? own);

/**
 * A clip as another level would leave it. The clip itself does not change, and what he turned over in it stays. Null: it
 * would be the same clip.
 */
export async function atLevel(
    clip: Pick<Clip, "movie">,
    { edit, list }: { edit: EditProject; list: ProposalsFile | undefined },
    wish: LevelWish
): Promise<ClipState | null> {
    if (wish.audience === null && !wish.atLeast) {
        return null;
    }

    const { movie } = clip;
    const file = list ?? { version: 1, movie, proposals: [] };
    const state = await stateOf({ movie, edit, file });
    const plan = planAudience(state, levelFor(state.look.audience, wish));

    if (planOps(state, plan).length === 0) {
        return null;
    }

    const after = await afterPlan(state, plan);
    const steady = withSteadyIds(edit, after.edit, "level");
    const named = proposalsFileSchema.parse(steady.named(after.file));
    return stateOf({ movie, edit: steady.edit, file: named, facts: state.input.facts });
}
