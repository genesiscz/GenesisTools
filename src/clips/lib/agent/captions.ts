import { CAPTIONS, type CaptionChoice, planCaptions, styleNamed } from "../caption-choice";
import { FOLLOWS, followBlocked } from "../caption-follow";
import { captionStyles, STYLE_CONTROLS } from "../caption-style";
import type { Clip } from "../clip";
import { type ClipState, openClip } from "../clip-state";
import { readOwnStyles } from "../own-styles";
import { setStage } from "../stage";
import { playsAt } from "./clock";
import { sheetOf } from "./looks";
import { controlsOf, previewOf, type TuningChange } from "./tuning";

const round = (value: number) => Math.round(value * 100) / 100;
const captionsIn = ({ file }: ClipState) =>
    file.proposals.find((item) => item.effect === CAPTIONS && item.state === "accepted");

/** The captions that the clip has, every style with one line about it, and where captions can stand here. */
export async function captionsOf(movie: string) {
    const state = await openClip(movie);
    const { facts, context } = setStage(state.input).scene(CAPTIONS);
    const values = captionsIn(state)?.values;
    const places = FOLLOWS.map((follow) => ({ ...follow, blocked: followBlocked(follow.id, facts, context) }));
    return {
        now: values ? { style: values.style ?? null, stands: values.follow ?? "still" } : null,
        styles: captionStyles(readOwnStyles()).map(({ id, group, about }) => `${id} (${group}): ${about}`),
        stands: places.filter(({ blocked }) => !blocked).map(({ id, about }) => `${id}: ${about}`),
        cannot: places.flatMap(({ id, blocked }) => (blocked ? [`${id}: ${blocked}`] : [])),
        ...(values ? { set: controlsOf(STYLE_CONTROLS, values) } : {}),
    };
}

/** Another style, another place or other controls of the captions; captions that were off come on. */
export function captionChange({ styleId, follow, changes }: CaptionChoice): TuningChange {
    const what = [
        styleId && `in the style ${styleId}`,
        follow && `standing ${follow}`,
        changes && "with other controls",
    ];
    return {
        did: `captions ${what.filter(Boolean).join(", ") || "on"}`,
        plan: (state) => planCaptions(state, { styleId, follow, changes }),
    };
}

/** The second at which the most is to be read: a style shows best on a long line. */
async function bestSecond(movie: string): Promise<number> {
    const state = await openClip(movie);
    const lines = (captionsIn(state)?.ops ?? []).flatMap((op) =>
        op.op === "text" ? [{ letters: op.text.length, sec: (Number(op.from) + Number(op.to)) / 2 }] : []
    );
    const played = lines.filter(({ sec }) => playsAt(state.edit, sec) !== null);
    const [longest] = played.sort((a, b) => b.letters - a.letters);

    if (!longest) {
        throw new Error("No caption shows in this clip. captions() tells whether it has any");
    }

    return round(longest.sec);
}

/** One second of the clip in several styles, side by side in one picture. The clip does not change. */
export async function tryStyles(clip: Clip, styles: readonly string[], at?: number) {
    const sec = at ?? (await bestSecond(clip.movie));
    const variants = [];

    for (const styleId of styles) {
        const { id } = styleNamed(styleId);
        variants.push({ name: id, project: await previewOf(clip.movie, captionChange({ styleId: id }))() });
    }

    return { ...(await sheetOf({ clip, variants, atSec: sec })), styles };
}
