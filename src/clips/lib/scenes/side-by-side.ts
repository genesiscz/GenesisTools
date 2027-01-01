import { clamp, middleOf, place, type Size } from "../crop";
import { type Box, type FactOf, type FactsFile, factsOf } from "../facts";
import { insideOf } from "../game-view";
import { median } from "../motion";
import { roomFor, textsIn } from "./head-room";
import { isFull, type PartBoxes } from "./layouts";
import { type Across, cutBy, type Person, peopleIn, placeForAll, reachOfAll } from "./persons";

/** Two people who sit side by side in one camera: a box of his own for each, so that both can be large. */

interface Span {
    fromSec: number;
    toSec: number;
}

/** What is known of the clip beside its facts. */
export interface PeopleFrame {
    source: Size;
    canvas: Size;
    /** The moment that the clip is about. */
    best: Span | null;
}

export type Side = "left" | "right";

export interface FoundPerson {
    /** What one half of the picture shows of him. */
    box: Box;
    /** The part of the camera that is his: from the one on his left to the one on his right. */
    region: Box;
}

export interface FoundPeople extends Readonly<Record<Side, FoundPerson>> {
    /** The one in the upper half, in the whole clip. */
    above: Side;
    /** The share of the stretch in which the one who is there less can be seen. */
    there: number;
    /** How many times larger the smaller one is than in the wide picture of both. */
    larger: number;
    /** So much of the width it takes to show both whole beside each other. */
    reach: number;
}

/**
 * Both have to be there for so much of the stretch. Somebody who falls under the table is back soon, and his empty half
 * is the joke, so a short absence counts as being there.
 */
const THERE = 0.7;
const AWAY_SEC = 12;
/** Whoever is seen in fewer pictures than this only looks in now and then. */
export const SEEN = 0.35;
/** Two halves are worth it when each one is so much larger than in the wide picture. */
const LARGER = 1.6;
/** Boxes are rounded, and the promise holds all the same. */
const ROUNDING = 0.004;

/** Whether two halves say more than the wide picture of both. */
export const areWorthHalves = ({ there, larger }: FoundPeople): boolean => there >= THERE && larger >= LARGER;

const HALF = 0.5;
/** The face takes so much of the height of its half: there is room for a cap above it and for the shoulders below. */
const FACE = 0.34;
/** Closer than this a lean cuts the chin. */
const CLOSEST = 0.42;
/** Where the middle of the face stands in its half, from the top. */
const FACE_AT = 0.47;
/** Hair and a cap end this far above the face, in heights of the face. */
const ABOVE = 0.7;

const usualOf = (person: Person, of: (box: Box) => number) => median(person.map(({ head }) => of(head.box)));
const acrossIn = (person: Person): Across[] => person.map(({ across }) => across);
const endOf = ({ x, width }: { x: number; width: number }) => x + width;

const steps = new WeakMap<FactsFile, number>();

/** How many readings so many seconds have when somebody is there all the time. */
export function readingsFor(facts: FactsFile, seconds: number): number {
    const known = steps.get(facts);
    const times = known ? [] : [...new Set(factsOf(facts, "head").map(({ atSec }) => atSec))].sort((a, b) => a - b);
    const step = known ?? median(times.slice(1).map((atSec, index) => atSec - times[index]));
    steps.set(facts, step);
    return step > 0 ? Math.max(1, seconds / step) : Number.POSITIVE_INFINITY;
}

const lengthOf = ({ fromSec, toSec }: Span) => toSec - fromSec;

/** The share of some stretches in which somebody is there, or away for a moment only. */
function thereIn(facts: FactsFile, person: Person, spans: readonly Span[]): number {
    const total = spans.reduce((sum, span) => sum + lengthOf(span), 0);
    const step = total / readingsFor(facts, total);
    const times = person.map(({ head }) => head.atSec).sort((a, b) => a - b);
    const within = (from: number, to: number) =>
        spans.reduce((sum, { fromSec, toSec }) => sum + Math.max(0, Math.min(to, toSec) - Math.max(from, fromSec)), 0);
    const seconds = times.reduce((sum, atSec, index) => {
        const next = times[index + 1] ?? Number.POSITIVE_INFINITY;
        return sum + within(atSec, next - atSec <= AWAY_SEC ? next : atSec + step);
    }, 0);
    return Math.min(1, seconds / total);
}

export const spreadOf = (values: readonly number[]): number => {
    const mean = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
    return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, values.length));
};

/** What counts as much as a mouth that speaks: a head that sways by this share of its size. */
const SPEAKS = 0.1;
const SWAYS = 0.25;
/** Who hides his face or falls out of the picture reacts more than one who only smiles. */
const HIDES = 2;
/** So much more than the other one, or nobody can say whose moment it is. */
const CLEARLY = 1.5;
/** No more than this is nothing at all: the sums of a still head leave a hair above 0. */
export const NOTHING = 1e-9;
/** A reaction starts a little before the sound of it, and goes on after it. */
const AROUND = { before: 0.5, after: 1.5 };

/** How much somebody does between two seconds: his mouth, his head, and whether he hides it. */
export function reactionOf(facts: FactsFile, heads: readonly FactOf<"head">[], { fromSec, toSec }: Span): number {
    const during = { fromSec: fromSec - AROUND.before, toSec: toSec + AROUND.after };
    const seen = heads.filter(({ atSec }) => atSec >= during.fromSec && atSec <= during.toSec);
    const seconds = Math.min(during.toSec, facts.durationSec) - Math.max(0, during.fromSec);
    const hidden = clamp(1 - seen.length / readingsFor(facts, seconds), 0, 1);

    if (seen.length < 2) {
        return HIDES * hidden;
    }

    const mouth = spreadOf(seen.flatMap(({ mouthOpen }) => (mouthOpen === null ? [] : [mouthOpen])));
    const [wide, tall] = [median(seen.map(({ box }) => box.width)), median(seen.map(({ box }) => box.height))];
    const sways =
        spreadOf(seen.map(({ box }) => middleOf(box).x)) / wide +
        spreadOf(seen.map(({ box }) => middleOf(box).y)) / tall;
    return mouth / SPEAKS + sways / SWAYS + HIDES * hidden;
}

/** Of all people in a camera the two who do the most. Null: a third one does as much, so nobody may be left out. */
function twoOf(
    facts: FactsFile,
    people: readonly Person[],
    spans: readonly Span[],
    best: Span | null
): [Person, Person] | null {
    if (people.length <= 2) {
        return people.length === 2 ? [people[0], people[1]] : null;
    }

    const isShown = best && spans.some((span) => best.fromSec < span.toSec && span.fromSec < best.toSec);
    const during = best && isShown ? [best] : [];
    // Only the time in which the camera shows: between two stretches nobody has a head, which looks like hiding.
    const seconds = spans.flatMap((span) =>
        Array.from({ length: Math.floor(span.toSec - span.fromSec) }, (_, index) => ({
            fromSec: span.fromSec + index + AROUND.before,
            toSec: span.fromSec + index + AROUND.before,
        }))
    );
    const doing = people.map((person) => {
        const heads = person.map(({ head }) => head);
        const usual = seconds.reduce((sum, second) => sum + reactionOf(facts, heads, second), 0) / seconds.length;
        return { person, much: usual + during.reduce((sum, moment) => sum + reactionOf(facts, heads, moment), 0) };
    });
    const [first, second, third] = [...doing].sort((a, b) => b.much - a.much);
    const chosen = people.filter((person) => person === first.person || person === second.person);
    // When the second does nothing, the third does as much.
    return second.much > NOTHING && second.much >= CLEARLY * third.much ? [chosen[0], chosen[1]] : null;
}

/** Who stands above for the whole clip: the one whose reaction is what the clip is about, else the left one. */
export function sideAbove(facts: FactsFile, span: Span, camera: Box, best: Span | null): Side {
    const pair = best && twoOf(facts, peopleIn(facts, span, camera, SEEN), [span], best);

    if (!pair) {
        return "left";
    }

    const [left, right] = pair.map((person) =>
        reactionOf(
            facts,
            person.map(({ head }) => head),
            best
        )
    );
    return right > NOTHING && right >= CLEARLY * left ? "right" : "left";
}

/** The heads of the two people in a camera, null when it does not hold two. */
export function pairIn(facts: FactsFile, span: Span, camera: Box): Record<Side, Array<FactOf<"head">>> | null {
    const pair = twoOf(facts, peopleIn(facts, span, camera, SEEN), [span], null);
    return pair && { left: pair[0].map(({ head }) => head), right: pair[1].map(({ head }) => head) };
}

/** The boxes of two people as parts of the picture, the upper one first. */
export const partsOfPeople = (people: FoundPeople): PartBoxes => ({
    "camera-person": people[people.above].box,
    "camera-person-2": people[people.above === "left" ? "right" : "left"].box,
});

/** The part of the camera that belongs to one of them: up to where the heads beside him come. */
function regionOf(person: Person, people: readonly Person[], camera: Box): Box {
    const index = people.indexOf(person);
    const reaches = people.map((other) => reachOfAll([acrossIn(other)]) ?? camera);
    const from = Math.max(camera.x, ...reaches.slice(0, index).map(endOf));
    const to = Math.min(endOf(camera), ...reaches.slice(index + 1).map(({ x }) => x));
    return { ...camera, x: place(from), width: place(Math.max(0, to - from)) };
}

/** The facts without the heads that were read while another scene was there. */
const withHeadsIn = (facts: FactsFile, spans: readonly Span[]): FactsFile => ({
    ...facts,
    facts: facts.facts.filter(
        (fact) =>
            fact.kind !== "head" || spans.some(({ fromSec, toSec }) => fact.atSec >= fromSec && fact.atSec <= toSec)
    ),
});

/** How far a box may go aside or down for the texts of the stream, as shares of its size. A little is better. */
const ASIDE = [0, 0.03, -0.03, 0.06, -0.06, 0.09, -0.09];
const DOWN = [0, 0.02, 0.04, 0.06];

/** How many texts a box cuts. The rest of a list of names in a corner looks like dirt. */
const cutsOf = (box: Box, texts: readonly Box[]): number =>
    texts.filter((text) => {
        const wide = Math.min(endOf(box), endOf(text)) - Math.max(box.x, text.x);
        const tall = Math.min(box.y + box.height, text.y + text.height) - Math.max(box.y, text.y);
        const shown = (Math.max(0, wide) * Math.max(0, tall)) / (text.width * text.height);
        return shown > 0.02 && shown < 0.98;
    }).length;

/** The same box a little beside its place when that cuts fewer texts, and nothing of his head. */
function besideTexts(box: Box, { person, region, texts }: { person: Person; region: Box; texts: readonly Box[] }): Box {
    const hairs = person.map(({ head }) => head.box.y - ABOVE * head.box.height).sort((a, b) => a - b);
    const hair = hairs[Math.floor(hairs.length / 4)];
    const tries = DOWN.flatMap((down) =>
        ASIDE.map((aside) => ({
            box: { ...box, x: place(box.x + aside * box.width), y: place(box.y + down * box.height) },
            away: Math.abs(aside) + down,
        }))
    ).filter(({ box: other, away }) => {
        const isInside = other.x >= region.x && endOf(other) <= endOf(region);
        const isIn = isInside && other.y + other.height <= region.y + region.height;
        return away === 0 || (isIn && other.y <= hair && cutBy([acrossIn(person)], other) === 0);
    });
    return tries.sort((a, b) => cutsOf(a.box, texts) - cutsOf(b.box, texts) || a.away - b.away)[0].box;
}

/** A box of its own for each of two people in one camera, null when it does not hold two who can be told apart. */
export function peopleFound({
    facts: all,
    spans,
    camera,
    above,
    frame: { source, canvas, best },
}: {
    facts: FactsFile;
    /** Every stretch in which this camera shows, in time order. Somebody who is away in one of them comes back. */
    spans: readonly Span[];
    camera: Box;
    above: Side;
    frame: PeopleFrame;
}): FoundPeople | null {
    const span = { fromSec: spans[0].fromSec, toSec: spans[spans.length - 1].toSec };
    const facts = spans.length === 1 ? all : withHeadsIn(all, spans);
    const people = peopleIn(facts, span, camera, SEEN);
    const pair = twoOf(facts, people, spans, best);

    if (!pair) {
        return null;
    }

    const room = isFull(camera) ? camera : insideOf(camera);
    // In a wide picture the two stand beside each other, and each has half of its width.
    const isWide = canvas.width > canvas.height;
    const half = isWide
        ? { width: HALF * canvas.width, height: canvas.height }
        : { width: canvas.width, height: HALF * canvas.height };
    const shape = (half.width * source.height) / (half.height * source.width);
    const regions = pair.map((person) => regionOf(person, people, room));
    const texts = textsIn(facts, span, room);
    // Both in one picture, as wide as a half is.
    const wide = isWide
        ? HALF * Math.min(room.width, (room.height * canvas.width * source.height) / (canvas.height * source.width))
        : roomFor({ facts, span, box: room, source, canvas }).width;
    const faces = pair.map((person) => usualOf(person, ({ height }) => height));
    const most = Math.min(room.height, ...regions.map(({ width }) => width / shape));
    const least = Math.max(...faces) / CLOSEST;
    // One size for both, because one camera shows them. A little closer than usual when only that is worth two halves.
    const height = Math.min(
        most,
        Math.max(least, Math.min(Math.max(...faces) / FACE, (wide * (1 - ROUNDING)) / LARGER / shape))
    );
    const found = pair.map((person, index): FoundPerson | null => {
        const region = regions[index];
        const width = height * shape;
        const middle = placeForAll(
            [acrossIn(person)],
            width,
            usualOf(person, (box) => middleOf(box).x)
        );
        const x = clamp(middle - width / 2, region.x, Math.max(region.x, endOf(region) - width));
        const hair = usualOf(person, (box) => box.y - ABOVE * box.height);
        const face = usualOf(person, (box) => middleOf(box).y);
        const y = clamp(Math.min(hair, face - FACE_AT * height), room.y, room.y + room.height - height);
        const box = { x: place(x), y: place(y), width: place(width), height: place(height) };
        return cutBy([acrossIn(person)], box) === 0
            ? { box: besideTexts(box, { person, region, texts }), region }
            : null;
    });
    const [left, right] = found;

    if (!left || !right) {
        return null;
    }

    return {
        above,
        left,
        right,
        there: Math.min(...pair.map((person) => thereIn(all, person, spans))),
        larger: wide / left.box.width,
        reach: reachOfAll(pair.map(acrossIn))?.width ?? 0,
    };
}
