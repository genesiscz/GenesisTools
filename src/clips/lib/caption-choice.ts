import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { type CaptionStyle, captionStyles, readStyle, STYLE_PARAMS } from "./caption-style";
import { type ClipState, type Plan, withFile } from "./clip-state";
import { factsOf } from "./facts";
import { CAPTION_EFFECTS } from "./look";
import { readOwnStyles } from "./own-styles";
import type { ParamValues } from "./params";
import { checkValues, mergeValues } from "./params";
import type { Proposal } from "./proposals";
import { chosenFor, saveChosen } from "./taste";
import { ChangedInEditor, TakenApart } from "./theirs";
import { type Changed, change, effectOf, planAdd, planLook, planTune } from "./tune";

/** The captions of a clip as a person chooses them: a style, where they stand, and his changes. */

export const CAPTIONS = "acting-captions";

export interface CaptionChoice {
    styleId?: string;
    follow?: string;
    /** The controls of the style and of the captions; null takes one back. */
    changes?: ParamValues;
    /** A whole look for all of the captions. It takes the place of every single change of the style. */
    look?: TextLook;
    /** Takes the captions out. Their style and every value rest, and a choice without anything brings them back. */
    off?: true;
}

export function styleNamed(id: string): CaptionStyle {
    const styles = captionStyles(readOwnStyles());
    const style = styles.find((item) => item.id === id);

    if (!style) {
        throw new Error(`There is no caption style ${id}. There are: ${styles.map((item) => item.id).join(", ")}`);
    }

    return style;
}

/**
 * The values of the effect for a choice. Another style begins without the changes that were made to the one before it,
 * also without those that hold for every clip.
 */
export function valuesOf({ styleId, follow, changes = {}, look }: CaptionChoice, taste: ParamValues = {}): ParamValues {
    const fresh =
        styleId === undefined ? {} : { words: null, look: null, ...ownValues(styleNamed(styleId).look, taste) };
    return {
        ...fresh,
        ...changes,
        ...(styleId === undefined ? {} : { style: styleId }),
        ...(follow === undefined ? {} : { follow }),
        ...(look ? { ...ownValues(look, taste), look } : {}),
    };
}

/** The single controls for a look: nothing, or its own value where a rule for every clip would change it. */
function ownValues(look: TextLook, taste: ParamValues): ParamValues {
    const own = new Map(Object.entries(readStyle(look)));
    return Object.fromEntries(
        STYLE_PARAMS.map(({ id }) => [
            id,
            // Null means "as the taste says", so a change that holds everywhere is answered with the style's own value.
            (taste[id] ?? null) === null ? null : (own.get(id) ?? null),
        ])
    );
}

/** What holds for every clip of this streamer, before anybody touches the clip. */
export const captionTaste = (streamer: string | null): ParamValues =>
    chosenFor(CAPTIONS, streamer).reduce<ParamValues>((all, layer) => mergeValues(all, layer), {});

export const REMEMBER = ["clip", "creator", "all"] as const;
export type Remember = (typeof REMEMBER)[number];

/** Gives the clip these captions, and with `remember` each new clip of its streamer, or every new clip. */
export async function setCaptions(
    movie: string,
    choice: CaptionChoice,
    remember: Remember = "clip",
    replace = false
): Promise<Changed> {
    const streamers: string[] = [];
    const answer = await change(movie, (state) => {
        const streamer = state.input.context.clip?.streamer;

        if (remember === "creator" && !streamer) {
            throw new Error("This clip has no streamer, so there is nobody to remember it for");
        }

        streamers.push(...(streamer ? [streamer] : []));
        return planCaptions(state, choice, { replace });
    });

    if (remember !== "clip") {
        const [streamer] = streamers;
        // Where a text stands and what it says belong to this one clip.
        const { place: _place, lines: _lines, ...kept } = valuesOf(choice, captionTaste(streamer ?? null));
        saveChosen(
            CAPTIONS,
            remember === "creator" ? { scope: "streamer", streamer } : { scope: "all" },
            checkValues(effectOf(CAPTIONS).params, kept)
        );
    }

    return answer;
}

/**
 * The change of the edit that gives the clip these captions, also when it has none yet. Another effect that writes the
 * words of the clip goes out for them.
 */
export function planCaptions(state: ClipState, choice: CaptionChoice, { replace = false } = {}): Plan {
    if (choice.off) {
        return planLook(state, { captions: false }, { replace });
    }

    // Who chooses captions wants to see them, so the switch goes on with them.
    if (!state.look.captions) {
        return planCaptions(withFile(state, { look: { ...state.file.look, captions: true } }), choice, { replace });
    }

    const isRival = (item: Proposal) =>
        item.state === "accepted" && item.effect !== CAPTIONS && CAPTION_EFFECTS.has(item.effect);
    const rivals = state.file.proposals.filter(isRival);
    // Captions that a person wrote by hand, or took apart, are not written over by another look.
    const theirs = state.file.proposals.find(
        (item) => item.state === "accepted" && CAPTION_EFFECTS.has(item.effect) && (item.apart || item.changedInEditor)
    );

    if (theirs?.apart) {
        throw new TakenApart(theirs);
    }

    if (theirs && !replace) {
        throw new ChangedInEditor(theirs);
    }

    if (rivals.length === 0) {
        return planOwn(state, choice);
    }

    const proposals = state.file.proposals.map(
        (item): Proposal => (isRival(item) ? { ...item, state: "proposed" } : item)
    );
    const plan = planOwn(withFile(state, { proposals }), choice);
    return { ...plan, remove: [...plan.remove, ...rivals] };
}

function planOwn(state: ClipState, choice: CaptionChoice): Plan {
    const values = valuesOf(choice, captionTaste(state.input.context.clip?.streamer ?? null));
    const known = state.file.proposals.find((proposal) => proposal.effect === CAPTIONS);

    if (known) {
        // A style that was saved since the captions were made is a choice too.
        const style = captionStyles(readOwnStyles()).map(({ id, title }) => ({ id, title }));
        const proposals = state.file.proposals.map((item) =>
            item === known ? { ...item, options: { ...item.options, style } } : item
        );
        return planTune(withFile(state, { proposals }), known.id, values, { replace: true });
    }

    const [word] = factsOf(state.input.facts, "word");

    if (!word) {
        throw new Error("This clip has no words, so there is nothing to write");
    }

    // Captions that were off rest with his values, and what is chosen now goes over them.
    const resting = state.file.tuned?.find(({ effect }) => effect === CAPTIONS)?.values;
    return planAdd(state, CAPTIONS, word.fromSec, mergeValues(resting, values));
}
