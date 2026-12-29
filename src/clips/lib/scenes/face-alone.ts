import { cropOf, middleOf, type Size } from "../crop";
import type { Box, FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { insideOf } from "../game-view";
import type { Stack } from "../layout";
import { median } from "../motion";
import { phrasesOf } from "../phrases";
import { isFull, type PartBoxes } from "./layouts";
import { headFactsIn, type Person, peopleIn, placeForAll } from "./persons";
import { SEEN } from "./side-by-side";
import { AHEAD_SEC, LEAST_READINGS, LEAST_SHOT_SEC, speakerAmong } from "./speaker";

/**
 * The camera fills the picture. A tall crop of it holds one head, so with two people in the camera, or with a camera
 * for each of them, it goes to the one who speaks. The middle between two people is a wall.
 */

interface Span {
    fromSec: number;
    toSec: number;
}

/** A longer silence or sentence is looked at in pieces: he may get up in the middle of it. */
const LONG_SEC = 6;
/** Somebody who is seen in fewer pictures than this share of the one who is seen most only looks in. */
const THERE = 0.5;
/** The head may stand so far from the middle, as a share of the width, before the picture moves after it. */
const ASIDE = 0.18;

/** One person in one of the cameras. */
interface Seat {
    camera: Box;
    person: Person;
}

/** The stretch in pieces of one sentence or one silence. Each is long enough to be looked at. */
function beatsOf(facts: FactsFile, { fromSec, toSec }: Span): Span[] {
    const words = factsOf(facts, "word")
        .filter((word) => word.toSec > fromSec && word.fromSec < toSec)
        .sort((a, b) => a.fromSec - b.fromSec);
    const said = phrasesOf(words).map((phrase) => ({
        fromSec: phrase[0].fromSec - AHEAD_SEC,
        toSec: phrase.at(-1)?.toSec ?? phrase[0].toSec,
    }));
    const edges = said.flatMap((phrase) => [phrase.fromSec, phrase.toSec]).sort((a, b) => a - b);
    const cuts = [fromSec];

    for (const edge of [...edges, toSec]) {
        const last = cuts[cuts.length - 1];

        if (edge - last < LEAST_SHOT_SEC || (edge < toSec && toSec - edge < LEAST_SHOT_SEC)) {
            continue;
        }

        const pieces = Math.ceil((edge - last) / LONG_SEC);
        cuts.push(...Array.from({ length: pieces }, (_, index) => last + ((index + 1) * (edge - last)) / pieces));
    }

    return cuts
        .map((cut, index) => ({ fromSec: cut, toSec: cuts[index + 1] ?? toSec }))
        .slice(0, Math.max(1, cuts.length - 1));
}

const during = (person: Person, { fromSec, toSec }: Span): Person =>
    person.filter(({ head }) => head.atSec >= fromSec && head.atSec < toSec);
const headsOf = (person: Person): Array<FactOf<"head">> => person.map(({ head }) => head);

/** Who shows in one piece: the one who speaks, else the one who showed before, else the larger one. */
function shownIn(seats: readonly Seat[], beat: Span, last: Seat | null): Seat | null {
    const all = seats.map((seat) => ({ seat, heads: headsOf(during(seat.person, beat)) }));
    const most = Math.max(...all.map(({ heads }) => heads.length));
    const seen = all.filter(({ heads }) => heads.length >= Math.max(LEAST_READINGS, THERE * most));

    if (seen.length === 0) {
        return null;
    }

    const speaker = speakerAmong(
        beat,
        seen.map(({ heads }) => heads)
    );

    if (speaker !== null) {
        return seen[speaker].seat;
    }

    const tall = ({ heads }: (typeof seen)[number]) => median(heads.map(({ box }) => box.height));
    return seen.find(({ seat }) => seat === last)?.seat ?? seen.sort((a, b) => tall(b) - tall(a))[0].seat;
}

/** What shows of his camera, with his head in the middle of it. */
function cropAt({ camera, person }: Seat, aspect: number, source: Size): Box {
    const within = insideOf(camera);
    const x = median(person.map(({ across }) => across.x));
    const y = median(person.map(({ head }) => middleOf(head.box).y));
    const crop = cropOf({ within, aspect, centre: { x, y }, source });
    const heads = person.map(({ across }) => across);
    return cropOf({ within, aspect, centre: { x: placeForAll([heads], crop.width, x), y }, source });
}

/** Whether his head usually stands where the picture shows it whole. */
function holds(crop: Box, person: Person): boolean {
    if (person.length < LEAST_READINGS) {
        return true;
    }

    const width = median(person.map(({ head }) => head.box.width));
    const x = median(person.map(({ head }) => middleOf(head.box).x));
    return Math.abs(x - middleOf(crop).x) <= Math.max(ASIDE * crop.width, (crop.width - width) / 2);
}

/**
 * The stretch in shots, each on one head. Null when nobody was ever seen in a camera: then nothing says which part of
 * it is the one to show.
 */
export function faceAlone({
    facts,
    span,
    boxes,
    source,
    canvas,
}: {
    facts: FactsFile;
    span: Span;
    boxes: PartBoxes;
    source: Size;
    canvas: Size;
}): Stack[] | null {
    const cameras = [boxes.camera, boxes["camera-2"]].flatMap((box) => (box && !isFull(box) ? [box] : []));
    const seats = cameras.flatMap((camera) =>
        peopleIn(facts, span, camera, SEEN).map((person): Seat => ({ camera, person }))
    );

    if (seats.length === 0) {
        return null;
    }

    const aspect = canvas.width / canvas.height;
    const shots: Array<{ seat: Seat; beats: Span[] }> = [];
    let waiting: Span[] = [];

    for (const beat of beatsOf(facts, span)) {
        const last = shots.at(-1);
        const seat = shownIn(seats, beat, last?.seat ?? null);

        if (!seat) {
            // Nobody is there, so the picture waits where it is for the one who comes back.
            (last?.beats ?? waiting).push(beat);
            continue;
        }

        const own = last?.seat === seat ? [...last.beats, beat] : [];
        const crop = own.length > 0 ? cropAt({ ...seat, person: partOf(seat, own) }, aspect, source) : null;

        if (last && crop && own.every((part) => holds(crop, during(seat.person, part)))) {
            last.beats.push(beat);
        } else {
            shots.push({ seat, beats: [...waiting, beat] });
            waiting = [];
        }
    }

    // Too few readings in every beat: nobody to show, so the caller lays the stretch out another way.
    if (shots.length === 0) {
        return null;
    }

    return shots.map(({ seat, beats }, index) => {
        const webcam = cropAt({ ...seat, person: partOf(seat, beats) }, aspect, source);
        return {
            kind: "stack",
            fromSec: beats[0].fromSec,
            toSec: shots[index + 1]?.beats[0].fromSec ?? span.toSec,
            webcam,
            game: webcam,
            seam: 1,
            layout: "camera-full",
        };
    });
}

const partOf = ({ person }: Seat, beats: readonly Span[]): Person => beats.flatMap((beat) => during(person, beat));

/** Whether a head is seen in a camera at this moment, so that a picture of it is a picture of somebody. */
export const isSeenAt = (facts: FactsFile, boxes: PartBoxes, atSec: number): boolean =>
    [boxes.camera, boxes["camera-2"]].some(
        (box) => box && headFactsIn(facts, { fromSec: atSec - NEAR_SEC, toSec: atSec + NEAR_SEC }, box).length > 0
    );

const NEAR_SEC = 0.5;
