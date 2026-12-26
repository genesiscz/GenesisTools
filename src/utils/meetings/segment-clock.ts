import { type ChannelEnergy, type ChannelLayout, ENERGY_BLOCKS_PER_SEC, QUIET } from "./energy";

/** What the clock check reads of a recorder's segment. */
export interface ClockedSegment {
    startSec: number;
    endSec: number;
    channel: string;
}

/** Which of the recorder's two channels left the clock. A recorder stamps each channel on its own. */
export type ShiftedChannel = "both" | "mic" | "call";

/** A stretch in which the recorder's segments left the clock of the sound. */
export interface SegmentClockShift {
    /** The starts of the first and the last moved segment, on the recorder's own times. */
    fromSec: number;
    toSec: number;
    channel: ShiftedChannel;
    /** Seconds added to the segments: above 0 the recorder ran early. */
    shiftSec: number;
    /** The recorder lost sound here piece by piece, so the seconds added grew from `shiftSec` to this. */
    toShiftSec?: number;
    segments: number;
    /**
     * The part of the moved segments whose own channel is the louder one, as saved and after the move. Absent just before
     * a new connection of the recorder, where the words of the final text gave the times (`placeBeforeReconnects`).
     */
    agreementBefore?: number;
    agreementAfter?: number;
}

export interface SegmentClock<T extends ClockedSegment> {
    /** The input array itself when nothing moved. */
    segments: readonly T[];
    shifts: SegmentClockShift[];
}

/** A shorter segment says too little about its channel. */
const MIN_SEGMENT_SEC = 1;
/** An offset is searched in windows of this length, because a recording can be right for half of its time. */
const WINDOW_SEC = 600;
const WINDOW_STEP_SEC = 300;
const MAX_SHIFT_SEC = 60;
const SHIFT_STEP_SEC = 0.5;
/** A smaller offset stays: the recognizer's own delay looks the same, and a line's length hides it. */
const MIN_SHIFT_SEC = 2;
/** Fewer moved segments fit an offset by chance. */
const MIN_MOVED = 20;
/** An offset is certain only when the moved segments agree with the sound this often, and this much more than before. */
const MIN_AGREEMENT = 0.8;
const MIN_GAIN = 0.1;
/** The cost of a new offset, in nats: about six segments must speak for it. The saved clock, or none, claims less. */
const OFFSET_COST = 12;
const RETURN_COST = 3;
/**
 * An offset must also beat every other one by this many nats. Where one side talks alone, many offsets fit equally
 * well. On 81 recordings, checked against the words, real offsets lead by 22 nats and more, false ones by 8 at most.
 */
const MIN_LEAD = 15;
/** Offsets nearer than this describe the same peak. */
const PEAK_SEC = 8;
/** A slide begins before the segments stop to fit the old offset, and ends after they fit the new one. */
const SLIDE_EDGE = 8;
/** How a segment on the right clock agrees with the sound (measured 0.85 to 0.95), as log likelihoods. */
const AGREES = Math.log(0.88);
const DIFFERS = Math.log(0.12);
const SAYS_NOTHING = Math.log(0.5);
/** What one segment more or less changes. */
const ONE_SEGMENT = AGREES - DIFFERS;

type Verdict = "agrees" | "differs" | "quiet";
type VerdictOf = (segment: ClockedSegment, shiftSec: number) => Verdict;
type Offset = Pick<SegmentClockShift, "channel" | "shiftSec">;
type Agreement = Required<Pick<SegmentClockShift, "agreementBefore" | "agreementAfter">>;

const LIKELIHOOD: Record<Verdict, number> = { agrees: AGREES, differs: DIFFERS, quiet: SAYS_NOTHING };
const SAVED: Offset = { channel: "both", shiftSec: 0 };

function onChannel(segment: ClockedSegment, channel: ShiftedChannel): boolean {
    return channel === "both" || (channel === "mic") === (segment.channel === "mic");
}

/** The loudness of one channel summed up to each block, so any stretch is one subtraction. */
function sums(channel: Float32Array): Float64Array {
    const total = new Float64Array(channel.length + 1);
    for (let i = 0; i < channel.length; i++) {
        total[i + 1] = total[i]! + channel[i]!;
    }

    return total;
}

/**
 * Puts the recorder's segments back on the clock of the sound. A recorder can lose its clock for a part of a
 * recording, and every reader of a line's channel then reads another moment. The two channels show it: on the right
 * clock a segment's own channel is the louder one in about nine of ten, on a wrong clock in every second one.
 *
 * An offset counts only when it is certain. Otherwise the segments stay as the recorder wrote them, the same array.
 */
export function alignSegments<T extends ClockedSegment>(
    segments: readonly T[],
    energy: ChannelEnergy,
    layout: ChannelLayout
): SegmentClock<T> {
    const saved = { segments, shifts: [] };
    if (layout === "unknown") {
        return saved;
    }

    const mic = sums(layout === "left-mic" ? energy.left : energy.right);
    const call = sums(layout === "left-mic" ? energy.right : energy.left);
    const blocks = Math.min(mic.length, call.length) - 1;
    const verdict: VerdictOf = (segment, shiftSec) => {
        const from = Math.round((segment.startSec + shiftSec) * ENERGY_BLOCKS_PER_SEC);
        const to = Math.round((segment.endSec + shiftSec) * ENERGY_BLOCKS_PER_SEC);
        if (from < 0 || to > blocks) {
            return "quiet";
        }

        const micSum = mic[to]! - mic[from]!;
        const callSum = call[to]! - call[from]!;
        if (micSum + callSum < QUIET * (to - from)) {
            return "quiet";
        }

        return (segment.channel === "mic") === micSum > callSum ? "agrees" : "differs";
    };
    const rows = segments
        .filter((row) => row.endSec - row.startSec >= MIN_SEGMENT_SEC)
        .sort((a, b) => a.startSec - b.startSec);
    const end = rows.at(-1)?.startSec ?? 0;
    const offsets = [SAVED];
    for (let from = 0; from <= end; from += WINDOW_STEP_SEC) {
        const window = rows.filter((row) => row.startSec >= from && row.startSec < from + WINDOW_SEC);
        const found = certainOffset(window, verdict);
        if (found && !offsets.some((known) => sameOffset(known, found) && known.shiftSec === found.shiftSec)) {
            offsets.push(found);
        }
    }

    if (offsets.length === 1) {
        return saved;
    }

    const stretches = stretchesOf(rows, bestPath(rows, offsets, verdict), verdict);
    stretches.forEach((gap, i) => {
        const [before, after] = [stretches[i - 1], stretches[i + 1]];
        if (gap.offset || !before?.offset || !after?.offset) {
            return;
        }

        const from = Math.max(before.from, gap.from - SLIDE_EDGE);
        const to = Math.min(after.to, gap.to + SLIDE_EDGE);
        gap.slide = slideBetween(rows.slice(from, to), before.offset, after.offset, verdict);
        if (gap.slide) {
            before.to = gap.from = from;
            after.from = gap.to = to;
        }
    });

    const moves = stretches.map((stretch) => moveOf(rows, stretch, verdict));
    if (!moves.some(Boolean)) {
        return saved;
    }

    const moved = segments.map((row) => {
        // A segment too short to check goes with the ones before it.
        const at = stretches.findLastIndex(({ from }) => rows[from]!.startSec <= row.startSec);
        const move = moves[Math.max(0, at)];
        if (!move || !onChannel(row, move.shift.channel)) {
            return row;
        }

        const { shift } = move;
        const shiftSec = move.at(row.startSec);
        shift.segments++;
        shift.fromSec = Math.min(shift.fromSec, row.startSec);
        shift.toSec = Math.max(shift.toSec, row.startSec);
        return { ...row, startSec: row.startSec + shiftSec, endSec: row.endSec + shiftSec };
    });
    return { segments: moved, shifts: moves.flatMap((move) => (move ? [move.shift] : [])) };
}

/** Neighbouring segments, `to` excluded, on one certain offset. Without an offset the saved times stay, or slide. */
interface Stretch {
    from: number;
    to: number;
    offset?: Offset;
    slide?: Slide;
}

/** The offset of each segment of a channel while it grows. */
interface Slide extends Pick<SegmentClockShift, "channel" | "agreementBefore" | "agreementAfter"> {
    fromShiftSec: number;
    toShiftSec: number;
    steps: { startSec: number; shiftSec: number }[];
}

interface Move {
    shift: SegmentClockShift;
    at: (startSec: number) => number;
}

function stretchesOf(
    rows: readonly ClockedSegment[],
    path: readonly (Offset | undefined)[],
    verdict: VerdictOf
): Stretch[] {
    const stretches: Stretch[] = [];
    for (let from = 0; from < rows.length; ) {
        const own = path[from];
        let to = from;
        while (to < rows.length && sameOffset(own, path[to])) {
            to++;
        }

        const stretch = rows.slice(from, to);
        const found = own?.shiftSec ? certainOffset(stretch, verdict, own.channel) : undefined;
        const certain = found && standsAlone(stretch, found, verdict) ? found : undefined;
        // While the clock slides, a few segments also fit the saved times by chance.
        const offset = own === SAVED && stretch.length >= MIN_MOVED ? SAVED : certain;
        const last = stretches.at(-1);
        if (last && !last.offset && !offset) {
            last.to = to;
        } else {
            stretches.push({ from, to, offset });
        }

        from = to;
    }

    return stretches;
}

/**
 * The offsets between two certain ones. The recorder counts the sound that reached its recognizer, so each piece that
 * got lost makes it run earlier by the length of the piece, and the offset only grows. Of all the ways to grow from one
 * end to the other, each weighs as much as its segments agree with the sound, and a segment gets the mean offset.
 */
function slideBetween(
    rows: readonly ClockedSegment[],
    before: Offset,
    after: Offset,
    verdict: VerdictOf
): Slide | undefined {
    const { channel } = before === SAVED ? after : before;
    const grown = after.shiftSec - before.shiftSec;
    if (grown < MIN_SHIFT_SEC || (after !== SAVED && after.channel !== channel)) {
        return undefined;
    }

    const own = rows.filter((row) => onChannel(row, channel));
    const tried = Array.from({ length: grown / SHIFT_STEP_SEC + 1 }, (_, i) => before.shiftSec + i * SHIFT_STEP_SEC);
    const fits = own.map((row) => tried.map((shiftSec) => Math.exp(LIKELIHOOD[verdict(row, shiftSec)])));
    const until = grownWeights(fits);
    const since = grownWeights(fits.toReversed().map((fit) => fit.toReversed()))
        .map((weights) => weights.toReversed())
        .toReversed();
    const steps = own.map(({ startSec }, i) => {
        // Both weights hold the segment's own fit once.
        const weights = tried.map((_, k) => (until[i]![k]! * since[i]![k]!) / fits[i]![k]!);
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        return { startSec, shiftSec: tried.reduce((sum, shiftSec, k) => sum + shiftSec * weights[k]!, 0) / total };
    });

    const saved = fitOf(own, { channel, shiftSec: 0 }, verdict);
    const heard = own.map((row, i) => verdict(row, steps[i]!.shiftSec)).filter((said) => said !== "quiet");
    const share = heard.filter((said) => said === "agrees").length / heard.length;
    return heard.length >= Math.max(MIN_MOVED, MIN_AGREEMENT * saved.heard) &&
        share >= MIN_AGREEMENT &&
        share - saved.share >= MIN_GAIN
        ? {
              channel,
              fromShiftSec: before.shiftSec,
              toShiftSec: after.shiftSec,
              steps,
              agreementBefore: saved.share,
              agreementAfter: share,
          }
        : undefined;
}

/** For each segment and offset, the weight of every way to reach it without a step back, its own fit included. */
function grownWeights(fits: readonly number[][]): number[][] {
    let reached: number[] | undefined;
    return fits.map((fit) => {
        let sum = 0;
        const weights = fit.map((own, k) => {
            sum += reached?.[k] ?? 0;
            return own * (reached ? sum : 1);
        });
        const top = Math.max(...weights);
        reached = weights.map((weight) => weight / top);
        return reached;
    });
}

/** How a stretch moves its segments; undefined when they stay as saved. The counts are filled in by the move. */
function moveOf(
    rows: readonly ClockedSegment[],
    { from, to, offset, slide }: Stretch,
    verdict: VerdictOf
): Move | undefined {
    const none = { fromSec: Infinity, toSec: -Infinity, segments: 0 };
    if (slide) {
        const { steps, fromShiftSec, ...shift } = slide;
        return {
            shift: { ...none, ...shift, shiftSec: fromShiftSec },
            at: (startSec) => (steps.findLast((step) => step.startSec <= startSec) ?? steps[0]!).shiftSec,
        };
    }

    if (!offset?.shiftSec) {
        return undefined;
    }

    const { channel, shiftSec } = offset;
    const own = rows.slice(from, to);
    return {
        shift: {
            ...none,
            channel,
            shiftSec,
            agreementBefore: fitOf(own, { channel, shiftSec: 0 }, verdict).share,
            agreementAfter: fitOf(own, offset, verdict).share,
        },
        at: () => shiftSec,
    };
}

type CertainOffset = Offset & Agreement;

/** How the segments of an offset's channel agree with the sound when the offset moves them. */
function fitOf(rows: readonly ClockedSegment[], { channel, shiftSec }: Offset, verdict: VerdictOf) {
    let nats = 0;
    let agrees = 0;
    let heard = 0;
    for (const row of rows) {
        if (!onChannel(row, channel)) {
            continue;
        }

        const said = verdict(row, shiftSec);
        nats += LIKELIHOOD[said];
        heard += said === "quiet" ? 0 : 1;
        agrees += said === "agrees" ? 1 : 0;
    }

    return { nats, heard, share: heard ? agrees / heard : 0 };
}

function searched(): number[] {
    return Array.from(
        { length: (2 * MAX_SHIFT_SEC) / SHIFT_STEP_SEC + 1 },
        (_, i) => i * SHIFT_STEP_SEC - MAX_SHIFT_SEC
    );
}

function standsAlone(rows: readonly ClockedSegment[], found: Offset, verdict: VerdictOf): boolean {
    const own = fitOf(rows, found, verdict).nats;
    return searched().every(
        (shiftSec) =>
            Math.abs(shiftSec - found.shiftSec) < PEAK_SEC ||
            own - fitOf(rows, { channel: found.channel, shiftSec }, verdict).nats >= MIN_LEAD
    );
}

/** The offset that a group of segments agrees on, when it is certain. */
function certainOffset(
    rows: readonly ClockedSegment[],
    verdict: VerdictOf,
    only?: ShiftedChannel
): CertainOffset | undefined {
    let best: { found: CertainOffset; gain: number } | undefined;
    for (const channel of only ? [only] : (["both", "mic", "call"] as const)) {
        const before = fitOf(rows, { channel, shiftSec: 0 }, verdict);
        if (before.heard < MIN_MOVED || before.share + MIN_GAIN > 1) {
            continue;
        }

        const tried = searched().map((shiftSec) => ({ shiftSec, fit: fitOf(rows, { channel, shiftSec }, verdict) }));
        // An offset that moves the segments into silence agrees on the few that are left.
        const gains = tried.map(({ fit }) =>
            fit.heard >= MIN_AGREEMENT * before.heard ? fit.nats - before.nats : -Infinity
        );
        const gain = Math.max(...gains);
        if (gain <= (best?.gain ?? OFFSET_COST)) {
            continue;
        }

        const { shiftSec, fit } = tried[middleOfPeak(gains)]!;
        best = { gain, found: { channel, shiftSec, agreementBefore: before.share, agreementAfter: fit.share } };
    }

    const found = best?.found;
    return found &&
        Math.abs(found.shiftSec) >= MIN_SHIFT_SEC &&
        found.agreementAfter >= MIN_AGREEMENT &&
        found.agreementAfter - found.agreementBefore >= MIN_GAIN
        ? found
        : undefined;
}

/** Turns are seconds long, so neighbouring offsets fit equally well. The middle of them is the likely one. */
function middleOfPeak(gains: readonly number[]): number {
    const top = Math.max(...gains);
    let from = gains.indexOf(top);
    let to = from;
    while (gains[from - 1]! >= top - ONE_SEGMENT) {
        from--;
    }

    while (gains[to + 1]! >= top - ONE_SEGMENT) {
        to++;
    }

    return Math.round((from + to) / 2);
}

/** Two found offsets that differ by the step of the search are one. `undefined` is no offset at all. */
function sameOffset(a: Offset | undefined, b: Offset | undefined): boolean {
    return a && b
        ? a === b ||
              (a !== SAVED &&
                  b !== SAVED &&
                  a.channel === b.channel &&
                  Math.abs(a.shiftSec - b.shiftSec) < MIN_SHIFT_SEC)
        : a === b;
}

/**
 * The likeliest offset of each segment, where every change has its cost (Viterbi). Undefined for a segment that no
 * offset explains better than chance: a clock that slides has another offset at each second.
 */
function bestPath(rows: readonly ClockedSegment[], offsets: readonly Offset[], verdict: VerdictOf) {
    const costs = rows.map((row) => [
        ...offsets.map((offset) => LIKELIHOOD[verdict(row, onChannel(row, offset.channel) ? offset.shiftSec : 0)]),
        SAYS_NOTHING,
    ]);
    const enter = [...offsets.map(({ shiftSec }) => (shiftSec ? OFFSET_COST : RETURN_COST)), RETURN_COST];
    const steps: number[][] = [];
    let score = (costs[0] ?? []).map((own, state) => own - (state ? enter[state]! : 0));
    for (const row of costs.slice(1)) {
        const top = score.indexOf(Math.max(...score));
        const prior = score;
        const back = prior.map((own, state) => (prior[top]! - enter[state]! > own ? top : state));
        score = row.map((own, state) => prior[back[state]!]! - (back[state] === state ? 0 : enter[state]!) + own);
        steps.push(back);
    }

    const path = [score.indexOf(Math.max(...score))];
    for (const back of steps.reverse()) {
        path.push(back[path.at(-1)!]!);
    }

    return path.reverse().map((state) => offsets[state]);
}
