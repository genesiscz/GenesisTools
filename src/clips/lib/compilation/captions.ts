import { hashOf } from "@genesiscz/utils/ai/media/order";
import { projectPathFor, textNoteSchema } from "@genesiscz/utils/recording-editor/project";
import { CAPTIONS, captionTaste, planCaptions, styleNamed } from "../caption-choice";
import type { Clip } from "../clip";
import { type ClipState, openClip } from "../clip-state";
import { editWith } from "../clip-still";
import { factsOf } from "../facts";
import { fileMemory } from "../file-memory";
import { CAPTION_EFFECTS } from "../look";
import { clipsDir, factsPathFor, proposalsPathFor, transcriptPathFor } from "../paths";
import type { Proposal } from "../proposals";
import type { HomeEdit } from "./faces";
import { type Entry, NO_CAPTIONS, OWN_CAPTIONS, type Plan, type VideoCaptions } from "./types";

/**
 * The captions of the clips in a video. Every clip was given its own at another time, so side by side they look like
 * several videos. The plan has one style for all of them, and a clip can have another one.
 */

/**
 * in-style: as the video asks. own: as the clip has them. by-hand: somebody changed them in the clip, and only a choice for
 * this one entry replaces that. no-style: the style is not in the library any more, so the clip shows its own. none: nobody
 * wants any, or the clip has no words.
 */
export const CAPTION_STATES = ["in-style", "own", "by-hand", "no-style", "none"] as const;
export type CaptionState = (typeof CAPTION_STATES)[number];

export interface Captioned {
    home: HomeEdit;
    state: CaptionState;
    /** The effect that wrote them, when the video chose their style. Else the list of the clip has it. */
    proposal?: Proposal;
}

/** The style of a new video: what the person chose for every clip, else the usual one. */
export function firstCaptions(): VideoCaptions {
    const { style } = captionTaste(null);
    return { style: typeof style === "string" ? style : "yellow-punch" };
}

export const captionsOf = ({ defaults }: Pick<Plan, "defaults">, entry: Pick<Entry, "captions">): VideoCaptions =>
    entry.captions ?? defaults.captions;

export function hasCaptionStyle(style: string): boolean {
    if (style === OWN_CAPTIONS || style === NO_CAPTIONS) {
        return true;
    }

    try {
        return styleNamed(style).id === style;
    } catch {
        return false;
    }
}

export const withoutCaptions = ({ edit, captions }: HomeEdit): HomeEdit => ({
    edit: { ...edit, texts: (edit.texts ?? []).filter(({ id }) => !captions.has(id)) },
    captions: new Set(),
});

/** The clip's own edit with its words in this style. The clip itself never changes. */
async function restyled(clip: Clip, home: Dressable, style: string, isForced: boolean): Promise<Captioned> {
    const own: Captioned = { home, state: home.captions.size > 0 ? "own" : "none" };
    const state = home.at ?? (await openClip(clip.movie));
    const theirs = state.file.proposals.find(
        (item) => item.state === "accepted" && CAPTION_EFFECTS.has(item.effect) && (item.apart || item.changedInEditor)
    );

    // Captions that were taken apart are single texts now, and no style can be laid over them.
    if (theirs && (theirs.apart || !isForced)) {
        return { home, state: "by-hand" };
    }

    if (!hasCaptionStyle(style)) {
        return { home, state: "no-style" };
    }

    if (factsOf(state.input.facts, "word").length === 0) {
        return own;
    }

    const plan = planCaptions(state, { styleId: style }, { replace: true });
    const planned = await editWith(state, plan);
    const others = withoutCaptions(home).edit;
    const known = new Set((state.edit.texts ?? []).map(({ id }) => id).filter((id) => !home.captions.has(id)));
    // The ids are new at every call, and a part whose edit has other ids would be rendered again.
    const texts = (planned.texts ?? [])
        .filter(({ id }) => !known.has(id))
        .map((text, index) => textNoteSchema.parse({ ...text, id: `caption-${index}` }));
    return {
        home: {
            edit: {
                ...others,
                texts: [...(others.texts ?? []), ...texts],
                looks: { ...planned.looks, ...others.looks },
            },
            captions: new Set(texts.map(({ id }) => id)),
        },
        state: texts.length > 0 ? "in-style" : "none",
        proposal: plan.file.proposals.find((item) => item.state === "accepted" && item.effect === CAPTIONS),
    };
}

const MOST_CLIPS = 300;
/** One memory for each style, because the clips of a page are asked for again after every change. */
const memories = new Map<string, ReturnType<typeof fileMemory<Promise<Captioned>>>>();

/** `at`: the clip on another level than its own, where other words are hidden. */
type Dressable = HomeEdit & { at?: ClipState };

/** A clip with the captions that the video wants from it. */
export async function captioned(
    clip: Clip,
    home: Dressable,
    { plan, entry, level }: { plan: Plan; entry: Entry; level: string }
): Promise<Captioned> {
    const { style } = captionsOf(plan, entry);

    if (style === OWN_CAPTIONS) {
        return { home, state: home.captions.size > 0 ? "own" : "none" };
    }

    if (style === NO_CAPTIONS) {
        return { home: withoutCaptions(home), state: "none" };
    }

    const isForced = entry.captions !== null;
    const look = hasCaptionStyle(style) ? hashOf(styleNamed(style).look) : null;
    const name = `${style} ${look} ${isForced} ${level}`;
    const memory = memories.get(name) ?? fileMemory<Promise<Captioned>>(MOST_CLIPS);
    memories.set(name, memory);
    const { movie } = clip;
    const taste = clipsDir("taste.json");
    const beside = [projectPathFor(movie), proposalsPathFor(movie), transcriptPathFor(movie), taste];
    return (
        memory(factsPathFor(movie), () => restyled(clip, home, style, isForced), beside) ?? {
            home,
            state: home.captions.size > 0 ? "own" : "none",
        }
    );
}
