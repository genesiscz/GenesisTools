import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FaceRun } from "@app/recorder/lib/library";
import { type EditProject, outputDurationUs, outputTimeOf, partOf } from "@genesiscz/utils/recording-editor/project";
import { planCaptions } from "../caption-choice";
import { liveliest, posterOf, renderStylePreview, type StylePreview } from "../caption-preview";
import type { Clip } from "../clip";
import { planBetween } from "../clip-plan";
import { type ClipState, openClip, withFile } from "../clip-state";
import { editWith } from "../clip-still";
import { factsOf } from "../facts";
import { layoutAt, onCanvas } from "../layout";
import { CAPTION_EFFECTS } from "../look";
import type { ParamValues } from "../params";
import { clipDir } from "../paths";
import { editKey, isRendered, spansOf } from "../preview";
import { setStage } from "../stage";
import type { Span } from "./cover";
import { mouthDuring } from "./mouth";
import { planHow, type Which } from "./plan";
import { type RudeWord, rudeWordsOf } from "./rude-words";
import { setNamed, valuesOfSet } from "./sets";

/** A moment of this clip with one word hidden by a mix, small and moving. Kept for as long as the clip stays as it is. */

export const MIX_PREVIEW_SEC = 2;
/** The word comes when a person has seen who speaks. */
const LEAD_SEC = 0.7;
/** The line between his face and the game in the usual layout, where the captions stand too. */
const USUAL_HEIGHT = 0.42;
const middleOf = ({ fromSec, toSec }: Span) => (fromSec + toSec) / 2;

export interface MixPreview extends StylePreview {
    /** 0..1 of the height of the picture: what a tile that shows a part of it has to have in its middle. */
    middle: number;
    /** When the word is hidden, in seconds of the preview. */
    wordSec: number;
}

/**
 * The word that every mix is shown on: the one that he chose, else a rude one, else one that he says anyway. A word that
 * YouTube left out has no letters to hide, and without a face nothing lies on a mouth, so such a word comes last.
 */
function wordFor(state: ClipState, word?: string): { which: Which; span: Span } {
    const { facts, context } = state.input;
    const shows = (item: RudeWord) =>
        (item.id === word ? 8 : 0) +
        (item.text === "" ? 0 : 4) +
        (mouthDuring(facts, item, 1) ? 2 : 0) +
        (item.hidden ? 1 : 0);
    const [known] = rudeWordsOf(state)
        .filter(({ kind }) => kind === "word")
        .sort((a, b) => shows(b) - shows(a));

    if (known) {
        return { which: { ids: [known.id] }, span: { fromSec: known.fromSec, toSec: known.toSec } };
    }

    const from = liveliest(facts, context.kept);
    // The longest word of the liveliest seconds: "a" under a tone shows nothing.
    const [said] = factsOf(facts, "word")
        .filter(({ fromSec }) => fromSec >= from + LEAD_SEC / 2 && fromSec < from + MIX_PREVIEW_SEC)
        .sort((a, b) => b.text.length - a.text.length);

    if (!said) {
        throw new Error("He says nothing in this clip, so there is no word to show it on");
    }

    return { which: { at: [middleOf(said)] }, span: { fromSec: said.fromSec, toSec: said.toSec } };
}

/** The height of the picture that a small tile has to show: between the hidden letters and the mouth. */
function heightOf({ input }: ClipState, edit: EditProject, span: Span): number {
    const { facts, context } = input;
    const atSec = middleOf(span);
    const written = (edit.texts ?? [])
        .filter(({ startUs, endUs, words }) => words && startUs <= atSec * 1e6 && atSec * 1e6 < endUs)
        .map(({ y }) => y);
    const [mouth] = mouthDuring(facts, span, 1) ?? [];
    const { source, canvas } = context;
    const { layout } = setStage(input);
    const shown = mouth && onCanvas({ box: mouth.box, span: layoutAt(layout, mouth.atSec), source, canvas });
    const heights = [...written, ...(shown ? [shown.y + shown.height / 2] : [])];
    return heights.length > 0 ? (Math.min(...heights) + Math.max(...heights)) / 2 : USUAL_HEIGHT;
}

/** The letters show only in captions, so a clip without them gets some for this picture. */
function withLetters(state: ClipState): ClipState {
    const has = state.file.proposals.some((item) => item.state === "accepted" && CAPTION_EFFECTS.has(item.effect));

    try {
        return has ? state : withFile(state, planCaptions(state, {}).file);
    } catch {
        // No words, or no room for them: the sound and the picture say enough.
        return state;
    }
}

export interface MixWish {
    /** A ready mix or an own one; `values` go over it. */
    set?: string;
    values?: ParamValues;
    /** The id of the word to show it on. */
    word?: string;
}

/** The edit on disk never changes. */
export async function planMixPreview(clip: Clip, { set, values = {}, word }: MixWish): Promise<MixPreview> {
    const state = await openClip(clip.movie);
    const { which, span } = wordFor(state, word);
    const wanted = { ...(set ? valuesOfSet(setNamed(set)) : {}), ...values };
    const captioned = withLetters(state);
    const { file } = planHow(captioned, which, wanted);
    const edit = await editWith(state, planBetween(state, file, ""));
    const from = outputTimeOf(edit, Math.round(Math.max(0, span.fromSec - LEAD_SEC) * 1e6)) ?? 0;
    const project = partOf(edit, from, Math.min(outputDurationUs(edit), from + MIX_PREVIEW_SEC * 1e6));
    const dir = join(clipDir(clip.id), "previews", "mixes");
    // What he tries by hand has one file for all of it: only the newest is looked at.
    const slot = join(dir, set && Object.keys(values).length === 0 && !word ? set : "try");
    mkdirSync(dir, { recursive: true });
    const said = outputTimeOf(edit, Math.round(middleOf(span) * 1e6)) ?? from;
    return {
        ...{ project, spans: spansOf(project), key: editKey(project) },
        ...{ middle: heightOf(state, edit, span), wordSec: Math.max(0, said - from) / 1e6 },
        ...{ movie: `${slot}.mp4`, edit: `${slot}.edit.json`, saved: `${slot}.json`, poster: `${slot}.jpg` },
    };
}

export const isMixRendered = (plan: StylePreview): boolean => isRendered(plan);
export const mixPosterOf = posterOf;

export const renderMixPreview = (
    plan: MixPreview,
    render: (argv: string[], signal: AbortSignal) => Promise<FaceRun>,
    signal: AbortSignal
): Promise<void> => renderStylePreview(plan, render, signal, plan.wordSec);
