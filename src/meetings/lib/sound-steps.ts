import { median } from "@genesiscz/utils/math";
import type { AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { findShape, SHAPE_STEP_SEC, type SoundShape, shapeAgreement } from "./sound-align";

/**
 * Where our tracks lie against the sound of the source, and where their clock jumps. A source that stopped and went on closes its
 * own hole: its sound and its transcript run on as if no time had passed, and ours did not stop. From there on every
 * piece of ours is late by the length of the hole. Such a hole lasts to the end of the recording, so the first and the
 * last piece show whether there is one, and a search by halves finds it. Pure: the caller decodes.
 */

/** A piece of ours on the clock of its stamps, whose second 0 is transcript second 0. */
export interface StampedPiece {
    source: AudioSource;
    file: string;
    /** Where in the file it starts. */
    fromSec: number;
    stampSec: number;
    durationSec: number;
}

export interface TrackCorrection {
    correctionSec: number;
    pieces: number;
    clear: number;
}

type Corrections = Partial<Record<AudioSource, TrackCorrection>>;

/** From `fromSec` (stamps) on these corrections hold; our sound from `lostFromSec` to there has no place at all. */
export interface ClockStep {
    lostFromSec: number;
    fromSec: number;
    sources: Corrections;
}

export interface ClockSteps {
    /** The corrections before the first step. A track without a clear piece has none when there is no step. */
    first: Corrections;
    /** Empty when the whole recording has one correction. */
    steps: ClockStep[];
}

/** Two tracks of one recording differ by 0.2 s, and one track moves by 0.1 s in three hours. A step is more. */
const STEP_SEC = 0.5;
/** Without a hole a piece is at most this far from its stamp. */
const NO_HOLE_SEC = 1.5;
/** A shorter piece has too little shape to find. */
const MIN_PIECE_SEC = 20;
/** Pieces further apart than this are of two captures: nothing ties the clock of one to the other. */
const CAPTURE_GAP_SEC = 1;
/** The search reaches this much further than the hole can be long. */
const MARGIN_SEC = 5;
/** Pieces per track that measure one stretch. */
const PER_STRETCH = 3;
/** When none of them is clear, so many more are tried: most minutes of a microphone hold only the others' voices. */
const MORE_PIECES = 13;
/** How much worse than the best place for a step another one may be and still count: about two seconds of speech. */
const UNSURE = 2;
const SNAP_SEC = 3;

interface Measured {
    index: number;
    correctionSec: number;
}

/** The items in an order that starts wide and gets denser: the middle first, then the middles of what is left. */
function spread<T>(items: readonly T[]): T[] {
    const ordered: T[] = [];
    const parts = [items];

    for (const part of parts) {
        const middle = Math.floor(part.length / 2);

        if (part.length > 0) {
            ordered.push(part[middle]!);
            parts.push(part.slice(0, middle), part.slice(middle + 1));
        }
    }

    return ordered;
}

export interface StepSearch {
    pieces: readonly StampedPiece[];
    /** Where the sound of the source ends, on the transcript clock. */
    sourceEndSec: number;
    /** Undefined when the piece does not decode. */
    shapeOf(piece: StampedPiece): Promise<SoundShape | undefined>;
    /** The source's sound of the same seat, from `fromStep` to `toStep` of the transcript clock (`SHAPE_STEP_SEC`). */
    referenceOf(source: AudioSource, fromStep: number, toStep: number): Promise<SoundShape | undefined>;
}

const toSteps = (sec: number) => Math.round(sec / SHAPE_STEP_SEC);
const endOf = (piece: StampedPiece) => piece.stampSec + piece.durationSec;

class StepFinder {
    readonly pieces: readonly StampedPiece[];
    /** The capture of each piece: all pieces that touch, of both tracks. */
    private readonly captures: number[] = [];
    private readonly found = new Map<number, Measured | undefined>();
    private readonly reachSec: number;

    constructor(private readonly search: StepSearch) {
        this.pieces = search.pieces.toSorted((a, b) => a.stampSec - b.stampSec);
        let end = Number.NEGATIVE_INFINITY;
        let capture = -1;

        for (const piece of this.pieces) {
            capture += piece.stampSec - end > CAPTURE_GAP_SEC ? 1 : 0;
            end = Math.max(end, endOf(piece));
            this.captures.push(capture);
        }

        // Our tracks end with the call or after it, so what they are longer than the source is the longest hole.
        this.reachSec = Math.max(0, end - search.sourceEndSec) + MARGIN_SEC;
    }

    async measure(index: number): Promise<Measured | undefined> {
        if (!this.found.has(index)) {
            this.found.set(index, await this.match(index));
        }

        return this.found.get(index);
    }

    /** The places where a piece can start; undefined when it is too short, or outside the source's sound. */
    private placesOf(index: number): { fromStep: number; toStep: number } | undefined {
        const piece = this.pieces[index]!;
        // Half of the piece has to lie inside the source's sound. Our recorder can run for hours after the call.
        const half = piece.durationSec / 2;
        const fromStep = toSteps(Math.max(piece.stampSec - this.reachSec, -half));
        const toStep = toSteps(Math.min(piece.stampSec + MARGIN_SEC, this.search.sourceEndSec - half));
        return piece.durationSec < MIN_PIECE_SEC || toStep < fromStep ? undefined : { fromStep, toStep };
    }

    private async match(index: number): Promise<Measured | undefined> {
        const piece = this.pieces[index]!;
        const places = this.placesOf(index);

        if (!places) {
            return undefined;
        }

        const { fromStep, toStep } = places;
        const shape = await this.search.shapeOf(piece);
        const reference = shape && (await this.search.referenceOf(piece.source, fromStep, toStep + shape.steps));

        if (!shape || !reference) {
            return undefined;
        }

        const at = findShape({ piece: shape, reference, fromStep: 0, toStep: toStep - fromStep });
        return at === undefined
            ? undefined
            : { index, correctionSec: (fromStep + at) * SHAPE_STEP_SEC - piece.stampSec };
    }

    /** The clear piece nearest to `start`, going one way: 1, 2, 4… further each time, so silence costs few reads. */
    private async clearFrom(start: number, way: 1 | -1, stop: number): Promise<Measured | undefined> {
        for (let jump = 0; ; jump = jump * 2 + 1) {
            const index = start + way * jump;

            if ((stop - index) * way < 0) {
                return undefined;
            }

            const measured = await this.measure(index);

            if (measured) {
                return measured;
            }
        }
    }

    /** A clear piece between two others, from the middle outwards. */
    private async clearBetween(low: number, high: number): Promise<Measured | undefined> {
        const middle = Math.floor((low + high) / 2);
        return (await this.clearFrom(middle, 1, high - 1)) ?? (await this.clearFrom(middle, -1, low + 1));
    }

    /** The clear piece of one track nearest to piece `index`, at it or going `way` from it. */
    private async nearestClear(source: AudioSource, index: number, way: 1 | -1): Promise<Measured | undefined> {
        const own = this.pieces.flatMap((piece, one) =>
            piece.source === source && (one - index) * way >= 0 ? [one] : []
        );
        const ordered = way === 1 ? own : own.reverse();

        for (let jump = 0; jump < ordered.length; jump = jump * 2 + 1) {
            const measured = await this.measure(ordered[jump]!);

            if (measured) {
                return measured;
            }
        }

        return undefined;
    }

    /**
     * Whether a track's own correction changed between two pieces. Two tracks can differ by a stable delay, which is no
     * step. When no track is heard on both sides, only a difference that a delay cannot explain counts.
     */
    private async isStep(before: Measured, after: Measured): Promise<boolean> {
        const sourceOf = ({ index }: Measured) => this.pieces[index]!.source;

        if (sourceOf(before) === sourceOf(after)) {
            return true;
        }

        const later = await this.nearestClear(sourceOf(before), after.index, 1);
        const earlier = await this.nearestClear(sourceOf(after), before.index, -1);
        const changes = [
            ...(later ? [later.correctionSec - before.correctionSec] : []),
            ...(earlier ? [after.correctionSec - earlier.correctionSec] : []),
        ];

        return changes.length > 0
            ? changes.every((change) => Math.abs(change) > STEP_SEC)
            : Math.abs(after.correctionSec - before.correctionSec) > NO_HOLE_SEC;
    }

    /** The clear pieces beside each step, in order. */
    private async stepsBetween(before: Measured, after: Measured): Promise<Array<[Measured, Measured]>> {
        if (Math.abs(before.correctionSec - after.correctionSec) <= STEP_SEC) {
            return [];
        }

        const middle = after.index - before.index > 1 ? await this.clearBetween(before.index, after.index) : undefined;
        if (middle) {
            return [...(await this.stepsBetween(before, middle)), ...(await this.stepsBetween(middle, after))];
        }

        return (await this.isStep(before, after)) ? [[before, after]] : [];
    }

    /** The correction of each track from piece `low` to piece `high`, which one clock holds together. */
    private async corrections(low: number, high: number): Promise<Corrections> {
        const result: Corrections = {};

        for (const source of new Set(this.pieces.map((piece) => piece.source))) {
            const own = this.pieces.flatMap((piece, index) =>
                piece.source === source && index >= low && index <= high ? [index] : []
            );
            const chosen = new Set(
                Array.from(
                    { length: PER_STRETCH },
                    (_, n) => own[Math.round((n * (own.length - 1)) / (PER_STRETCH - 1))]
                )
            );
            const clear: number[] = [];

            for (const index of [...chosen].filter((one) => one !== undefined)) {
                const measured = await this.measure(index);
                clear.push(...(measured ? [measured.correctionSec] : []));
            }

            const untried = own.filter((index) => !chosen.has(index) && this.placesOf(index));
            const rest = clear.length > 0 ? [] : spread(untried).slice(0, MORE_PIECES);

            for (const index of rest) {
                chosen.add(index);
                const measured = await this.measure(index);

                if (measured) {
                    clear.push(measured.correctionSec);
                    break;
                }
            }

            if (clear.length > 0) {
                result[source] = { correctionSec: median(clear)!, pieces: chosen.size, clear: clear.length };
            }
        }

        return result;
    }

    /**
     * Where the step is, between two clear pieces. Before it our sound is the source's at the old correction, after
     * it at the new one. Every second that both explain equally well (silence, a pause of our own recording) is left out.
     */
    private async placeStep(options: {
        before: { piece: number; sources: Corrections };
        after: { piece: number; sources: Corrections };
        holeSec: number;
    }): Promise<{ lostFromSec: number; fromSec: number }> {
        const { before, after } = options;
        const startSec = Math.floor(this.pieces[before.piece]!.stampSec);
        const seconds = Math.ceil(endOf(this.pieces[after.piece]!)) - startSec;
        const early = new Float64Array(seconds);
        const late = new Float64Array(seconds);

        for (const piece of this.pieces) {
            const shape =
                endOf(piece) > startSec && piece.stampSec < startSec + seconds
                    ? await this.search.shapeOf(piece)
                    : undefined;

            for (const [scores, sources] of [
                [early, before.sources],
                [late, after.sources],
            ] as const) {
                const correction = sources[piece.source]?.correctionSec;

                if (!shape || correction === undefined) {
                    continue;
                }

                const placed = toSteps(piece.stampSec + correction);
                const reference = await this.search.referenceOf(piece.source, placed, placed + shape.steps);

                for (let second = 0; reference && second < seconds; second++) {
                    const from = toSteps(startSec + second - piece.stampSec);
                    const steps = toSteps(1);

                    if (from >= 0 && from + steps <= shape.steps) {
                        scores[second] =
                            scores[second]! + shapeAgreement({ shape, from }, { shape: reference, from }, steps);
                    }
                }
            }
        }

        const hole = Math.max(0, Math.round(options.holeSec));
        let score = late.subarray(hole).reduce((sum, value) => sum + value, 0);
        const scores = [score];

        for (let second = 0; second + hole < seconds; second++) {
            score += early[second]! - late[second + hole]!;
            scores.push(score);
        }

        const best = Math.max(...scores);
        const good = scores.flatMap((value, second) => (value >= best - UNSURE ? [second] : []));
        const fromSec = startSec + good.at(-1)! + Math.max(0, options.holeSec);
        const captureSec = this.captureOf(after.piece).fromSec;
        return {
            lostFromSec: startSec + good[0]!,
            // A new capture that starts within a few seconds of the step has the new clock from its first sample on.
            fromSec: Math.abs(fromSec - captureSec) <= SNAP_SEC ? captureSec : fromSec,
        };
    }

    /** The first piece of the capture that holds piece `index`, and the end of that capture. */
    private captureOf(index: number): { fromSec: number; toSec: number } {
        const own = this.pieces.filter((_, one) => this.captures[one] === this.captures[index]);
        return { fromSec: own[0]!.stampSec, toSec: Math.max(...own.map(endOf)) };
    }

    async find(): Promise<ClockSteps | undefined> {
        const last = this.pieces.length - 1;
        const opening = await this.clearFrom(0, 1, last);
        const closing = opening && (await this.clearFrom(last, -1, opening.index));

        if (!opening || !closing) {
            return undefined;
        }

        const pairs = await this.stepsBetween(opening, closing);
        const edges = [
            opening.index,
            ...pairs.flatMap(([before, after]) => [before.index, after.index]),
            closing.index,
        ];
        const stretches: Array<{ low: number; high: number; sources: Corrections }> = [];

        for (let at = 0; at < edges.length; at += 2) {
            const [low, high] = [edges[at]!, edges[at + 1]!];
            stretches.push({ low, high, sources: await this.corrections(low, high) });
        }

        const steps: ClockStep[] = [];

        for (const [at, [from, to]] of pairs.entries()) {
            const [before, after] = [stretches[at]!, stretches[at + 1]!];
            steps.push({
                ...(await this.placeStep({
                    before: { piece: from.index, sources: before.sources },
                    after: { piece: to.index, sources: after.sources },
                    holeSec: from.correctionSec - to.correctionSec,
                })),
                sources: this.shared(after.sources),
            });
        }

        const first = this.captureOf(opening.index);
        const startSec = this.pieces[0]!.stampSec;
        const lateStart = Math.abs(opening.correctionSec) > NO_HOLE_SEC && first.fromSec > startSec;

        // A hole before the first clear piece: nothing measured what lies before its capture.
        if (lateStart) {
            steps.unshift({
                lostFromSec: startSec,
                fromSec: first.fromSec,
                sources: this.shared(stretches[0]!.sources),
            });
        }

        // A capture after the last clear piece may have any clock, also when the source was heard to its end.
        const measured = this.captureOf(closing.index);
        const endSec = Math.max(...this.pieces.map(endOf));
        const next = this.pieces.find((piece) => piece.stampSec >= measured.toSec);

        if (next && next.stampSec + closing.correctionSec < this.search.sourceEndSec) {
            steps.push({
                lostFromSec: measured.toSec,
                fromSec: endSec,
                sources: this.shared(stretches.at(-1)!.sources),
            });
        }

        if (steps.length === 0) {
            return { first: stretches[0]!.sources, steps };
        }

        return { first: lateStart ? {} : this.shared(stretches[0]!.sources), steps };
    }

    /** A track that no piece measured takes the other one's correction: one recorder stamps both, 0.2 s apart. */
    private shared(sources: Corrections): Corrections {
        const known = Object.values(sources)[0];
        const all = [...new Set(this.pieces.map((piece) => piece.source))];
        return Object.fromEntries(
            all.flatMap((source) => {
                const own = sources[source] ?? known;
                return own ? [[source, own]] : [];
            })
        );
    }
}

/** The corrections and the steps of the clock, undefined when no piece has a clear place. */
export async function findClockSteps(search: StepSearch): Promise<ClockSteps | undefined> {
    return search.pieces.length > 0 ? new StepFinder(search).find() : undefined;
}
