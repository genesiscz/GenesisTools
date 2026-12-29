import { openProject } from "@app/recorder/lib/edit";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { retimeRecord, retimeSource } from "@genesiscz/utils/recording-editor/retime-source";
import { z } from "zod";
import type { Clip } from "../clip";
import { onClip } from "../clip-line";
import { writeMovedWork } from "../moved-work";
import { type LineValue, lineSchema, type ParamValues } from "../params";
import { type ProposalsFile, readProposals } from "../proposals";
import { change, planAdd } from "../tune";
import { CAPTIONS, captionLines, saveWords } from "./first-edit";
import { type PlacedScene, stretchesOf } from "./layout";
import { phraseLines } from "./phrases";
import type { SaidScene } from "./said-scenes";
import { heldTogether } from "./spoken";
import type { StudioVideo } from "./types";

/**
 * The edit of a clip that a person changed, on a movie that was built again. Every change stays and moves with the
 * sentence it belongs to; the captions are laid out anew where other words are said.
 */
export interface HandEdit {
    edit: EditProject;
    /** What stood on words that are gone. */
    lost: string[];
    /** What stands in a sentence with new words, and may not fit it any more. */
    touched: string[];
    /** How much later the movie ends. */
    movedSec: number;
    proposals: ProposalsFile | null;
    /** The controls of the captions as the person left them; null when he took the captions out. */
    captions: ParamValues | null;
}

type Built = NonNullable<StudioVideo["built"]>["scenes"];
const linesOf = (value: unknown): LineValue[] => z.array(lineSchema).safeParse(value).data ?? [];
const second = (us: number) => `${(us / 1e6).toFixed(1)} s`;

/** The things of an edit that stand in one of these stretches, as a person would name them. */
export function touchedIn(edit: EditProject, stretches: ReadonlyArray<readonly [number, number]>): string[] {
    const named = [
        ...edit.zooms.map((item) => ({ ...item, what: `the zoom at ${second(item.startUs)}` })),
        ...(edit.texts ?? []).map((item) => ({ ...item, what: `the text "${item.text}"` })),
        ...(edit.shapes ?? []).map((item) => ({ ...item, what: `the ${item.kind} at ${second(item.startUs)}` })),
        ...(edit.redactions ?? []).map((item) => ({ ...item, what: `the hidden part at ${second(item.startUs)}` })),
        ...(edit.layers?.media ?? []).map((item) => ({
            startUs: item.startUs ?? 0,
            endUs: item.endUs ?? edit.source.durationUs,
            what: `the layer ${item.name ?? "at " + second(item.startUs ?? 0)}`,
        })),
    ];
    return named
        .filter(({ startUs, endUs }) => stretches.some(([from, to]) => startUs < to && endUs > from))
        .map(({ what }) => what);
}

/** A card may come a moment before its first word, so the middle of a line says which sentence it belongs to. */
const standsIn = ({ fromSec, toSec }: LineValue, { fromUs, toUs }: Pick<PlacedScene, "fromUs" | "toUs">): boolean => {
    const middle = ((fromSec + toSec) / 2) * 1e6;
    return middle >= fromUs && middle < toUs;
};

/** The lines that the Studio itself would have written for these words. */
function ownLines(say: string): Set<string> {
    const words = say
        .split(/\s+/)
        .filter(Boolean)
        .map((word, index) => ({ word, start: index, end: index + 1 }));
    return new Set(phraseLines(heldTogether(words), words.length).map(({ text }) => text));
}

/** The lines of the new captions: a line that a person corrected stays with its sentence, as long as that one says the same. */
function mergedLines(
    old: readonly LineValue[],
    before: Built,
    scenes: readonly SaidScene[]
): { lines: ParamValues; lost: string[] } {
    const lines = linesOf(captionLines(scenes).lines);
    const lost: string[] = [];
    const kept = scenes.flatMap(({ say, placed }) => {
        const was = before.find(({ id }) => id === placed.id);
        const mine = old.filter((line) => was && standsIn(line, was));
        const own = ownLines(was?.say ?? "");
        const byHand = mine.filter(({ text }) => !own.has(text));
        const now = lines.filter((line) => standsIn(line, placed));

        if (byHand.length === 0 || !was) {
            return now;
        }

        if (was.say !== say) {
            lost.push(...byHand.map(({ text }) => `the corrected caption "${text}"`));
            return now;
        }

        const shift = (placed.fromUs - was.fromUs) / 1e6;
        return mine.map((line) => ({ ...line, fromSec: line.fromSec + shift, toSec: line.toSec + shift }));
    });
    return { lines: lines.length > 0 ? { lines: kept } : {}, lost };
}

/** Works out where the work of the person stands on the new movie. Nothing is written. */
export async function moveHandEdit({
    movie,
    before,
    scenes,
}: {
    movie: string;
    before: Built;
    scenes: readonly SaidScene[];
}): Promise<HandEdit> {
    const { project } = await openProject(movie);
    const next = scenes.map(({ say, placed }): PlacedScene & { say: string } => ({ ...placed, say }));
    const stretches = stretchesOf(before, next);
    const file = readProposals(movie);
    const captions = file?.proposals.find(({ effect, state }) => effect === CAPTIONS && state === "accepted");
    const texts = new Set((file?.made?.[captions?.id ?? ""] ?? []).map(({ id }) => id));
    const plain = { ...project, texts: project.texts?.filter(({ id }) => !texts.has(id)) };
    const durationUs = next.at(-1)?.toUs ?? project.source.durationUs;
    const { edit, lost } = retimeSource(plain, stretches, { ...project.source, durationUs });
    const others = file && {
        ...file,
        proposals: file.proposals.filter((item) => item !== captions),
        tuned: file.tuned?.filter(({ effect }) => effect !== CAPTIONS),
        made: Object.fromEntries(Object.entries(file.made ?? {}).filter(([id]) => id !== captions?.id)),
    };
    const own = file?.tuned?.find(({ effect }) => effect === CAPTIONS)?.values ?? {};
    const merged = mergedLines(linesOf(own.lines), before, scenes);
    const newWords = stretches.flatMap(({ now, newWords: other }) => (now && other ? [now] : []));
    return {
        edit,
        lost: [...lost, ...(captions ? merged.lost : [])],
        touched: touchedIn(edit, newWords),
        movedSec: (durationUs - project.source.durationUs) / 1e6,
        proposals: others ? retimeRecord(others, stretches) : null,
        captions: captions ? { ...own, ...merged.lines } : null,
    };
}

/** One sentence for the person before anything happens; null when nothing of his work moves or goes. */
/** An agent may build as often as it wants, but only the person says yes to what a build moves or loses of his work. */
export const ASK_ABOUT_HAND_EDIT =
    "A person changed this clip by hand, and the build would move or lose some of it. Ask that person, or leave this movie and make a new take of a part.";

export function questionOf({
    movedSec,
    lost,
    touched,
}: Pick<HandEdit, "movedSec" | "lost" | "touched">): string | null {
    const later =
        Math.abs(movedSec) >= 0.05
            ? [
                  `The end moves by ${movedSec > 0 ? "+" : ""}${movedSec.toFixed(1)} s, and what you changed moves with its sentence.`,
              ]
            : [];
    const gone = lost.length > 0 ? [`This is lost: ${lost.join(", ")}.`] : [];
    const look =
        touched.length > 0 ? [`Look again at what stands in a sentence with new words: ${touched.join(", ")}.`] : [];
    const said = [...later, ...gone, ...look];
    return said.length > 0 ? said.join(" ") : null;
}

/** Writes the moved edit as one change. The undo steps end here, because they belong to the movie before. */
export const keepHandEdit = (kept: KeptEdit): Promise<void> => onClip(kept.clip.movie, () => keepNow(kept));

interface KeptEdit {
    video: StudioVideo;
    clip: Clip;
    scenes: readonly SaidScene[];
    hand: HandEdit;
}

async function keepNow({ clip, scenes, hand }: KeptEdit): Promise<void> {
    const { movie } = clip;
    writeMovedWork({ movie, edit: hand.edit, proposals: hand.proposals });
    saveWords(clip, scenes);

    if (hand.captions) {
        const values = hand.captions;
        await change(movie, (state) => planAdd(state, CAPTIONS, 0, values));
    }
}
