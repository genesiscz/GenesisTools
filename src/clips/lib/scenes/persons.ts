import { middleOf, place } from "../crop";
import { type Box, type FactOf, type FactsFile, factsOf } from "../facts";
import { median } from "../motion";

/**
 * Everybody who is in a camera, and whether a layout keeps them. A guest who is cut away is the worst fault of a
 * layout, so this is a check of its own: it does not ask which rule chose the layout.
 */

/** Without a cut-out of the person: a cap, hair and headphones make a head this much wider than its face. */
const WIDER = 1.4;
/** The back of a head that turns lies this far from the middle of the face, as a share of its width. */
const BACK = 0.35;
/** In so many pictures a head may be cut by more than a tenth of its width. */
export const CUT = { pictures: 0.05, width: 0.1 };
/** Somebody belongs to the stretch when he is in so many of its pictures. */
const MOST_PICTURES = 0.5;
/** A face this much smaller than the largest one hangs on the wall or stands far behind. */
const SMALL = 0.5;

/** Where a head stands across the picture. */
export interface Across {
    x: number;
    width: number;
}

/** Where a head stands across the picture, with everything on it. */
export function acrossOf({ box, yaw, whole }: FactOf<"head">): Across {
    if (whole) {
        return { x: whole.x + whole.width / 2, width: whole.width };
    }

    // Who looks to the right has his cap and his headphones further to the left.
    const turned = Math.sin(((yaw ?? 0) * Math.PI) / 180);
    return { x: middleOf(box).x - BACK * box.width * turned, width: WIDER * box.width };
}

export const headFactsIn = (facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box) =>
    factsOf(facts, "head").filter((head) => {
        const { x, y } = middleOf(head.box);
        const isInside = x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
        return isInside && head.atSec >= span.fromSec && head.atSec <= span.toSec;
    });

/** The heads without those that hang on a wall or stand far behind: nobody has to keep them in the picture. */
export function inFront<T extends { box: Box }>(heads: readonly T[]): T[] {
    const largest = median(heads.map((head) => head.box.height));
    return heads.filter((head) => head.box.height >= SMALL * largest);
}

/** Whether so much of a head lies outside of a part of the picture that everybody sees it. */
export const isCut = (head: Across, from: number, width: number) =>
    Math.max(0, from - (head.x - head.width / 2)) + Math.max(0, head.x + head.width / 2 - from - width) >
    CUT.width * head.width;

/** One person in a camera: every reading of his head, and where it stands across the picture. */
export type Person = ReadonlyArray<{ head: FactOf<"head">; across: Across }>;

/** Each person who is in a camera for most of a stretch, or for another share of its pictures, from the left. */
export function peopleIn(
    facts: FactsFile,
    span: { fromSec: number; toSec: number },
    box: Box,
    share = MOST_PICTURES
): Person[] {
    const pictures = Map.groupBy(inFront(headFactsIn(facts, span, box)), (head) => head.atSec);
    const each = [...pictures.values()].map((list) =>
        list
            .sort((a, b) => middleOf(a.box).x - middleOf(b.box).x)
            .map((head) => ({ head, across: withinCamera(acrossOf(head), box) }))
    );
    const least = share * each.length;
    const count = Math.max(0, ...each.map((list) => list.length));
    const many = Array.from({ length: count }, (_, index) => index + 1).findLast(
        (size) => each.filter((list) => list.length >= size).length >= least
    );

    if (!many) {
        return [];
    }

    // Where each one usually stands is known from the pictures that show all of them.
    const full = each.filter((list) => list.length === many);
    const places = Array.from({ length: many }, (_, index) => median(full.map((list) => list[index].across.x)));
    const all = each.flat();
    const nearest = (head: Across) =>
        places.reduce((best, x, index) => (Math.abs(x - head.x) < Math.abs(places[best] - head.x) ? index : best), 0);
    return places
        .map((_, index) => all.filter(({ across }) => nearest(across) === index))
        .filter((list) => list.length >= least);
}

/** The cut-out and the faces are read at the same pace, but not in the same frames. */
export const TOP_NEAR_SEC = 0.15;
/** Without a cut-out: hair and a cap end this far above the face, in heights of the face. */
export const ABOVE_FACE = 0.7;
/** So much of a head, from its top to its chin, can lie outside of a picture before a viewer sees it. */
const HEAD_MISSING = 0.05;

/** Where a head stands down the picture: from the top of hair, cap or headphones to the chin. */
export interface Down {
    top: number;
    bottom: number;
}

/** The heads of each person of a camera down the picture, as far as the camera shows them. */
export function headsDownIn(facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): Down[][] {
    const tops = factsOf(facts, "matte").flatMap((fact) => fact.tops);
    return peopleIn(facts, span, box).map((person) =>
        person.map(({ head: { atSec, box: face } }) => {
            // The cut-out has one top for each time: that of somebody else is not right above this face.
            const near = tops.filter(
                (top) =>
                    Math.abs(top.atSec - atSec) <= TOP_NEAR_SEC &&
                    top.y <= face.y &&
                    top.y >= face.y - 1.5 * face.height
            );
            const top = near.length > 0 ? Math.min(...near.map(({ y }) => y)) : face.y - ABOVE_FACE * face.height;
            return { top: Math.max(box.y, top), bottom: Math.min(box.y + box.height, face.y + face.height) };
        })
    );
}

const isCutDown = ({ top, bottom }: Down, y: number, height: number) =>
    Math.max(0, y - top) + Math.max(0, bottom - y - height) > HEAD_MISSING * (bottom - top);

/** Whether a picture cuts the top or the chin of somebody more often than a viewer forgives. */
export const cutsHeadsDown = (persons: readonly Down[][], { y, height }: { y: number; height: number }): boolean =>
    persons.some((heads) => heads.filter((head) => isCutDown(head, y, height)).length > CUT.pictures * heads.length);

/** The upper edge of a picture this high that cuts the fewest heads, as near to `wanted` as that allows. */
export function placeDown(persons: readonly Down[][], height: number, wanted: number): number {
    const heads = persons.flat();
    const places = [wanted, ...heads.flatMap(({ top, bottom }) => [top, bottom - height])];
    const cut = (y: number) => heads.filter((head) => isCutDown(head, y, height)).length;
    return places
        .map((y) => ({ y, cut: cut(y) }))
        .reduce((best, place) => {
            const isNearer = Math.abs(place.y - wanted) < Math.abs(best.y - wanted);
            return place.cut < best.cut || (place.cut === best.cut && isNearer) ? place : best;
        }).y;
}

/** The heads of each person who is in a camera for most of a stretch, from the left. */
export const personsIn = (facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): Across[][] =>
    peopleIn(facts, span, box).map((person) => person.map(({ across }) => across));

/** What lies outside of the camera is not in the stream, so no layout can cut it. */
export function withinCamera(head: Across, box: Box): Across {
    const from = Math.max(box.x, head.x - head.width / 2);
    const to = Math.min(box.x + box.width, head.x + head.width / 2);
    return { x: (from + to) / 2, width: Math.max(0, to - from) };
}

/** How many persons a part of the picture cuts more often than a viewer forgives. */
export const cutBy = (persons: readonly Across[][], { x, width }: { x: number; width: number }): number =>
    persons.filter((heads) => heads.filter((head) => isCut(head, x, width)).length > CUT.pictures * heads.length)
        .length;

/** From where to where a picture has to reach so that it cuts nobody. Null when nobody was seen. */
export function reachOfAll(persons: readonly Across[][]): { x: number; width: number } | null {
    if (persons.length === 0) {
        return null;
    }

    // A half of what is allowed may be cut on each side.
    const rare = CUT.pictures / 2;
    const spare = (head: Across) => (0.5 - CUT.width / 2) * head.width;
    const from = Math.min(
        ...persons.map((heads) =>
            rankOf(
                heads.map((head) => head.x - spare(head)),
                rare
            )
        )
    );
    const to = Math.max(
        ...persons.map((heads) =>
            rankOf(
                heads.map((head) => head.x + spare(head)),
                1 - rare
            )
        )
    );
    return { x: place(from), width: place(to - from) };
}

function rankOf(values: number[], share: number): number {
    const sorted = values.sort((a, b) => a - b);
    const at = share * (sorted.length - 1);
    return sorted[share < 0.5 ? Math.floor(at) : Math.ceil(at)];
}

/** The place of a picture that is this wide: as near to `wanted` as it can be while everybody is in it. */
export function placeForAll(persons: readonly Across[][], width: number, wanted: number): number {
    const reach = reachOfAll(persons);

    if (!reach) {
        return wanted;
    }

    // Too narrow for all of them: then their middle, and the check finds out who is cut.
    return reach.width > width
        ? reach.x + reach.width / 2
        : Math.min(Math.max(wanted, reach.x + reach.width - width / 2), reach.x + width / 2);
}
