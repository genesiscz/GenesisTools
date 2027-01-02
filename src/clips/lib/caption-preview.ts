import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FaceRun } from "@app/recorder/lib/library";
import { logger } from "@genesiscz/utils/logger";
import { type EditProject, outputDurationUs, outputTimeOf, partOf } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { groupWords } from "./caption-cards";
import { type CaptionChoice, planCaptions } from "./caption-choice";
import { withoutViewers } from "./caption-text";
import type { Clip } from "./clip";
import { type ClipState, openClip } from "./clip-state";
import { editWith } from "./clip-still";
import { type Fact, type FactsFile, factsOf } from "./facts";
import { clipDir } from "./paths";
import { editKey, isRendered, type PreviewPlan, renderPreview, spansOf } from "./preview";

/** Two moving seconds of a clip with a caption style, kept for as long as the clip stays as it is. */

export const STYLE_PREVIEW_SEC = 2;
/** The first card has come by then, and its first words are lit. */
const POSTER_SEC = 1.1;
const LEAD_SEC = 0.15;

/** What is said instead in a clip without words, so that a style can be seen on it. */
const EXAMPLES: Readonly<Record<string, string>> = {
    cs: "Počkej, cože? To snad ne!",
    sk: "Počkaj, čože? To snáď nie!",
    en: "Wait, what? No way!",
};
const EXAMPLE_WORD_SEC = 0.36;

/** The words of the example for a clip that has none of its own; null when he speaks himself. */
export function exampleFor({ input }: Pick<ClipState, "input">): string | null {
    const hasWords = input.facts.facts.some(({ kind }) => kind === "word");
    return hasWords ? null : (EXAMPLES[input.context.language ?? "en"] ?? EXAMPLES.en);
}

/** A tile holds so many letters, and shorter ones do not show how a style looks. */
const PHRASE = { words: 3, letters: 16, least: 6 };

/**
 * Two or three words that he says one after another, for the tiles of the styles; without words the start of the example.
 * It is what he says and never the name of the clip: one that nobody named is called "At 10:58".
 */
export function phraseFor(state: Pick<ClipState, "input">): string {
    const { facts, context } = state.input;
    const spoken = withoutViewers(
        factsOf(facts, "word").map((word) => ({ ...word, z: 0 })),
        context
    );
    const lettersIn = (text: string) => text.replace(/[^\p{L}]/gu, "").length;
    const phrases = groupWords(spoken, PHRASE)
        // A number or the hidden name of a viewer is no word that he says.
        .filter((group) => group.length > 1 && group.every(({ text }) => /^[^\d*]*\p{L}[^\d*]*$/u.test(text)))
        .map((group) => ({ group, letters: lettersIn(group.map(({ text }) => text).join("")) }));
    // The one with the most letters is no "a já to".
    const [best] = phrases.filter(({ letters }) => letters >= PHRASE.least).sort((a, b) => b.letters - a.letters);
    const said = best?.group ?? phrases[0]?.group ?? [];
    const text = said.length > 0 ? said.map((word) => word.text).join(" ") : (exampleFor(state) ?? EXAMPLES.en);
    return text
        .split(" ")
        .slice(0, said.length > 0 ? PHRASE.words : 2)
        .join(" ")
        .replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "");
}

function withExample(state: ClipState): ClipState {
    const example = exampleFor(state);

    if (example === null) {
        return state;
    }

    const from = (state.input.context.kept[0]?.fromSec ?? 0) + LEAD_SEC;
    const words = example.split(" ").map(
        (text, index): Fact => ({
            kind: "word",
            fromSec: from + index * EXAMPLE_WORD_SEC,
            toSec: from + (index + 1) * EXAMPLE_WORD_SEC,
            text,
            estimated: true,
        })
    );
    const { facts } = state.input;
    return { ...state, input: { ...state.input, facts: { ...facts, facts: [...facts.facts, ...words] } } };
}

/** The start of the two seconds in which he says the most, inside one part that the edit keeps. */
export function liveliest(facts: FactsFile, kept: ReadonlyArray<{ fromSec: number; toSec: number }>): number {
    const words = factsOf(facts, "word");
    const starts = words.flatMap(({ fromSec }) => {
        const from = Math.max(0, fromSec - LEAD_SEC);
        const inside = kept.some((part) => from >= part.fromSec && from + STYLE_PREVIEW_SEC <= part.toSec);
        const during = words.filter((word) => word.fromSec >= from && word.toSec <= from + STYLE_PREVIEW_SEC);
        return inside ? [{ from, letters: during.reduce((sum, word) => sum + word.text.length, 0) }] : [];
    });
    return starts.sort((a, b) => b.letters - a.letters || a.from - b.from)[0]?.from ?? kept[0]?.fromSec ?? 0;
}

function twoSeconds(project: EditProject, fromSec: number): EditProject {
    const from = outputTimeOf(project, Math.round(fromSec * 1e6)) ?? 0;
    return partOf(project, from, Math.min(outputDurationUs(project), from + STYLE_PREVIEW_SEC * 1e6));
}

export interface StylePreview extends PreviewPlan {
    poster: string;
}

/** The edit on disk never changes. */
export async function planStylePreview(clip: Clip, choice: CaptionChoice & { styleId: string }): Promise<StylePreview> {
    const state = withExample(await openClip(clip.movie));
    // A picture writes nothing, so it may show what a change would do to captions a person worked on.
    const edit = await editWith(state, planCaptions(state, choice, { replace: true }));
    const project = twoSeconds(edit, liveliest(state.input.facts, state.input.context.kept));
    const dir = join(clipDir(clip.id), "previews", "styles");
    // A style with changes has one file for all of them: only the newest is looked at.
    const tried = Object.values(choice.changes ?? {}).some((value) => value !== null) || choice.follow;
    const slot = join(dir, tried ? `${choice.styleId}-try` : choice.styleId);
    mkdirSync(dir, { recursive: true });
    return {
        project,
        spans: spansOf(project),
        key: editKey(project),
        movie: `${slot}.mp4`,
        edit: `${slot}.edit.json`,
        saved: `${slot}.json`,
        poster: `${slot}.jpg`,
    };
}

export const isStyleRendered = (plan: StylePreview) => isRendered(plan);
export const posterOf = ({ poster }: StylePreview) => (existsSync(poster) ? poster : null);

export async function renderStylePreview(
    plan: StylePreview,
    render: (argv: string[], signal: AbortSignal) => Promise<FaceRun>,
    signal: AbortSignal,
    /** The second of the preview that stands for it. */
    posterSec: number = POSTER_SEC
): Promise<void> {
    await renderPreview(plan, render, signal);

    try {
        await runVideoCommand({
            command: [
                ...["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", String(posterSec), "-i", plan.movie],
                ...["-frames:v", "1", "-q:v", "4", plan.poster],
            ],
            signal,
            timeoutMs: 30_000,
        });
    } catch (error) {
        // The movie is what was asked for. Without its poster a list shows the picture of the style.
        logger.warn({ error, movie: plan.movie }, "[clips] no poster of a caption preview");
    }
}
