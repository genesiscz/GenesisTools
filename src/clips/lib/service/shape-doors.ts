import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import type { Clip } from "../clip";
import { type ClipState, openClip, type Plan } from "../clip-state";
import { belongsToClip, captionsBack } from "../compilation/face-list";
import { faceState } from "../compilation/face-now";
import { chooseInFace, inFace, throughFace } from "../compilation/face-steps";
import type { Proposal } from "../proposals";
import { change, planAdd } from "../tune";
import { parseChoice } from "../variants";
import { plainWarnings } from "./plain-warnings";
import type { ClipDetail, Changed as Notice } from "./protocol";

/** A clip, and its other shape when one is named. */
export interface Shape {
    clipId: string;
    format?: string;
}

export interface DoorParts {
    clipOf: (clipId: string) => Clip;
    /** The clip as a window shows it, in the shape that is named. */
    detail: (clipId: string, format?: string) => Promise<ClipDetail>;
    changed: (notice: Notice) => void;
}

interface Warned {
    warnings: string[];
}

/**
 * The one door of every method that takes a `format`. With one, a change is a step of the clip in that shape, and the clip
 * itself stays as it is. Only what is one thing in every shape (its words, its cuts, a tone over a word) goes to the clip, also
 * from there, and it is a step of both.
 */
export function shapeDoors({ clipOf, detail, changed }: DoorParts) {
    const answer = async ({ clipId, format }: Shape, warnings: string[]) => {
        changed({ what: "clip", id: clipId });
        return { ...(await detail(clipId, format)), warnings: plainWarnings(warnings) };
    };
    const state = async ({ clipId, format }: Shape): Promise<ClipState> => {
        const clip = clipOf(clipId);
        return format ? faceState(clip, formatNamed(format)) : openClip(clip.movie);
    };
    /** `work` gets the movie of the clip, or the path that names its shape. "hand": it changes an element of the edit. */
    const here = <T>({ clipId, format }: Shape, work: (movie: string) => Promise<T>, by: "list" | "hand" = "list") => {
        const clip = clipOf(clipId);
        return format ? inFace(clip, formatNamed(format), work, by) : work(clip.movie);
    };
    const inClip = <T>({ clipId, format }: Shape, work: (movie: string) => Promise<T>) => {
        const clip = clipOf(clipId);
        return format ? throughFace(clip, formatNamed(format), work) : work(clip.movie);
    };
    /** Goes to the clip when one of the effects is one thing in every shape. */
    const byEffects = async <T>(shape: Shape, ids: readonly string[], work: (movie: string) => Promise<T>) => {
        const isOfClip = shape.format
            ? (await state(shape)).file.proposals.some((item) => ids.includes(item.id) && belongsToClip(item))
            : false;
        return isOfClip ? inClip(shape, work) : here(shape, work);
    };

    return {
        ...{ answer, state, here, inClip },
        /** A change that is planned from the list. */
        plan: async (shape: Shape, plan: (now: ClipState) => Plan, ids: readonly string[] = []) => {
            const { warnings }: Warned = await byEffects(shape, ids, (movie) => change(movie, plan));
            return answer(shape, warnings);
        },
        /**
         * Accepts, opens or drops effects. An idea for a cut that only the list of the shape has goes into the clip at the
         * same moment.
         */
        answerIdeas: async <T extends Warned & { changed: Array<{ id: string }>; unchanged: Array<{ id: string }> }>(
            shape: Shape,
            ids: readonly string[],
            work: (movie: string, ids: readonly string[]) => Promise<T>
        ) => {
            const known = shape.format ? (await state(shape)).file.proposals : [];
            const ofClip = ids.filter((name) =>
                known.some((item) => [name, parseChoice(name).id].includes(item.id) && belongsToClip(item))
            );
            const rest = ids.filter((id) => !ofClip.includes(id));
            const answers: T[] = [];

            if (ofClip.length > 0) {
                answers.push(await inClip(shape, (movie) => work(movie, ofClip)));
            }

            if (rest.length > 0) {
                answers.push(await here(shape, (movie) => work(movie, rest)));
            }

            return {
                changed: answers.flatMap((item) => item.changed.map(({ id }) => id)),
                unchanged: answers.flatMap((item) => item.unchanged.map(({ id }) => id)),
                warnings: answers.flatMap((item) => item.warnings),
            };
        },
        /** An effect by hand. A cut goes into the clip, wherever it was asked for. */
        add: async (shape: Shape, plan: Parameters<typeof planAdd>[1], atSec: number, values?: ParamsOfAdd) => {
            let id = "";
            const work = (movie: string) =>
                change(movie, (now) => {
                    const next = planAdd(now, plan, atSec, values);
                    id = next.add.find((item) => item.effect === plan)?.id ?? "";
                    return next;
                });
            const isOfClip = shape.format
                ? planAdd(await state(shape), plan, atSec, values).add.some(belongsToClip)
                : false;
            const { warnings } = await (isOfClip ? inClip(shape, work) : here(shape, work));
            return { ...(await answer(shape, warnings)), id };
        },
        /** The captions come from the clip, or from the video, again. */
        captionsBack: async (shape: Shape, show: boolean) => {
            if (shape.format) {
                await chooseInFace(
                    clipOf(shape.clipId),
                    formatNamed(shape.format),
                    show ? "Captions" : "No captions",
                    (now) => captionsBack(now, show)
                );
            }

            return answer(shape, []);
        },
    };
}

type ParamsOfAdd = Parameters<typeof planAdd>[3];
export type ShapeDoors = ReturnType<typeof shapeDoors>;

/** A big switch that is turned in a shape leaves the cuts alone: they are the clip's, and nobody asked for other ones. */
export function withoutCuts({ file }: ClipState, plan: Plan): Plan {
    const isOfShape = (item: Proposal) => !belongsToClip(item);
    const asBefore = (item: Proposal): Proposal =>
        file.proposals.find(({ id }) => id === item.id) ?? { ...item, state: "proposed" };
    return {
        ...plan,
        remove: plan.remove.filter(isOfShape),
        add: plan.add.filter(isOfShape),
        file: {
            ...plan.file,
            proposals: plan.file.proposals.map((item) => (isOfShape(item) ? item : asBefore(item))),
        },
    };
}
