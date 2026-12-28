import { median } from "@genesiscz/utils/math";
import { sharedInOrder, spokenWords } from "./channel-words";
import type { EvidenceSegment } from "./evidence";
import type { TranscriptEntry } from "./types";

type Channel = EvidenceSegment["channel"];

/**
 * A stretch of final lines that a source wrote on the clock of a sound file that had lost sound. The lines of `channel`
 * whose old start is from `fromSec` on were said `shiftSec` later.
 */
export interface LineShift {
    channel: Channel;
    /** The old start of the first line that moved. */
    fromSec: number;
    /** The old start of the last line that moved. */
    toSec: number;
    /** Whole seconds, always above 0: a file only loses sound, so a clock that counts it only runs early. */
    shiftSec: number;
    lines: number;
}

export interface PlacedLines {
    /** The input array itself when nothing moved. */
    transcript: TranscriptEntry[];
    shifts: LineShift[];
}

/** A nearer place is the business of the recorder's segments (`segment-clock.ts`), which can be wrong by as much. */
const MIN_SHIFT_SEC = 60;
/** Fewer lines at one distance stand there by chance: on 100 recordings without this loss at most 6 did. */
const MIN_LINES = 20;
/** The lines of one stretch agree on their distance to this. */
const SAME_SEC = 5;
/** The part of the lines of a stretch that must agree. */
const MIN_AGREEMENT = 0.9;
/** A line of fewer words stands in too many places. */
const MIN_WORDS = 5;
/** The part of a line's runs of three words that must stand at a place. */
const MIN_SHARE = 0.4;
/** The usual length of a word, to place the words inside a line. */
const WORD_SEC = 0.35;
/** The time around a known place in which the words of a line are looked for. */
const REACH_SEC = { before: 3, after: 5 };
/** So many live lines must repeat the final text at one distance before it counts as a repeat. */
const MIN_REPEATS = 3;

interface TimedText {
    startSec: number;
    endSec?: number;
    text: string;
}

interface Place {
    /** Seconds from the asked start to where the words stand. */
    offsetSec: number;
    /** The part of the asked runs of three words that stand there. */
    share: number;
}

/** The words of a text with their times, and where each run of three words stands. */
class WordClock {
    private readonly words: { word: string; atSec: number }[] = [];
    private readonly runs = new Map<string, number[]>();

    constructor(texts: readonly TimedText[]) {
        for (const { text, startSec, endSec } of texts.toSorted((a, b) => a.startSec - b.startSec)) {
            const spoken = spokenWords(text);
            const wordSec = endSec === undefined ? WORD_SEC : (endSec - startSec) / Math.max(1, spoken.length);
            this.words.push(...spoken.map((word, index) => ({ word, atSec: startSec + index * wordSec })));
        }

        for (let at = 0; at + 2 < this.words.length; at++) {
            const run = `${this.words[at]!.word} ${this.words[at + 1]!.word} ${this.words[at + 2]!.word}`;
            const known = this.runs.get(run);

            if (known) {
                known.push(at);
            } else {
                this.runs.set(run, [at]);
            }
        }
    }

    /** Every place that holds at least `MIN_SHARE` of the words said from `startSec` on. */
    places(words: readonly string[], startSec: number): Place[] {
        const offsets: number[] = [];

        for (let at = 0; at + 2 < words.length; at++) {
            for (const found of this.runs.get(`${words[at]} ${words[at + 1]} ${words[at + 2]}`) ?? []) {
                offsets.push(this.words[found]!.atSec - startSec - at * WORD_SEC);
            }
        }

        offsets.sort((a, b) => a - b);
        const places: Place[] = [];

        for (let from = 0; from < offsets.length; ) {
            let to = from;

            while (to < offsets.length && offsets[to]! - offsets[from]! <= SAME_SEC) {
                to++;
            }

            const share = Math.min(1, (to - from) / (words.length - 2));

            if (share >= MIN_SHARE) {
                places.push({ offsetSec: median(offsets.slice(from, to))!, share });
            }

            from = to;
        }

        return places;
    }

    /** The part of the words that stands, in order, where a line that starts at `startSec` is spoken. */
    shareAt(words: readonly string[], startSec: number): number {
        const fromSec = startSec - REACH_SEC.before;
        const toSec = startSec + words.length * WORD_SEC + REACH_SEC.after;
        let low = 0;
        let high = this.words.length;

        while (low < high) {
            const mid = (low + high) >> 1;

            if (this.words[mid]!.atSec < fromSec) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }

        const near: string[] = [];

        for (let at = low; at < this.words.length && this.words[at]!.atSec <= toSec; at++) {
            near.push(this.words[at]!.word);
        }

        return words.length ? sharedInOrder(words, near) / words.length : 0;
    }
}

/** Where a line's words stand in the words of one channel: near its own time, or steadily elsewhere. */
interface Vote {
    index: number;
    startSec: number;
    channel: Channel;
    offsetSec: number;
}

const isHome = ({ offsetSec }: Pick<Vote, "offsetSec">) => Math.abs(offsetSec) <= MIN_SHIFT_SEC;

/** The distances on which at least `MIN_LINES` lines agree, the smallest first. */
function commonOffsets(votes: readonly Vote[]): number[] {
    let left = votes.map(({ offsetSec }) => offsetSec).sort((a, b) => a - b);
    const found: number[] = [];

    for (;;) {
        // The densest place first: one that starts at the smallest offset would cut a wide group in two.
        let best: number[] = [];

        for (let from = 0, to = 0; from < left.length; from++) {
            while (to < left.length && left[to]! - left[from]! <= SAME_SEC) {
                to++;
            }

            best = to - from > best.length ? left.slice(from, to) : best;
        }

        if (best.length < MIN_LINES) {
            return found.sort((a, b) => a - b);
        }

        const middle = median(best)!;
        found.push(middle);
        left = left.filter((offset) => Math.abs(offset - middle) > 2 * SAME_SEC);
    }
}

/**
 * The offset of each vote when the offset only grows with the time, as it does when a file loses one piece of sound
 * after another, so that as many votes as possible agree.
 */
function growingPath(votes: readonly Vote[], offsets: readonly number[]): number[] {
    const agrees = (vote: Vote, state: number) => Number(Math.abs(vote.offsetSec - offsets[state]!) <= SAME_SEC);
    let score = offsets.map(() => 0);
    const steps: number[][] = [];

    for (const vote of votes) {
        const from: number[] = [];
        let top = 0;
        score = score.map((own, state) => {
            top = own > score[top]! ? state : top;
            from.push(top);
            return score[top]! + agrees(vote, state);
        });
        steps.push(from);
    }

    let state = score.lastIndexOf(Math.max(...score));
    const path: number[] = [];

    for (const from of steps.reverse()) {
        path.push(state);
        state = from[state]!;
    }

    return path.reverse();
}

/** A stretch of one channel that stands elsewhere, from its first to its last sure line. */
interface Stretch {
    channel: Channel;
    /** Old times: lines after `afterSec` and up to `fromSec` can belong to it, the ones from `fromSec` on do. */
    afterSec: number;
    fromSec: number;
    untilSec: number;
    /** As measured; the median of the lines at home is the recognizer's own delay and is not part of the move. */
    offsetSec: number;
    shiftSec: number;
}

function stretchesOf(channel: Channel, votes: readonly Vote[]): Stretch[] {
    // Sound that is lost makes a clock run early, never late: words that stand before their line are another matter.
    const later = votes.filter((vote) => !isHome(vote) && vote.offsetSec > 0);
    const offsets = commonOffsets(later);

    if (!offsets.length) {
        return [];
    }

    const homes = votes.filter(isHome).map(({ offsetSec }) => offsetSec);
    const delaySec = median(homes) ?? 0;
    const states = [delaySec, ...offsets];
    const path = growingPath(votes, states);
    return offsets.flatMap((offsetSec, index) => {
        const own = votes.filter((_, at) => path[at] === index + 1);
        const agreeing = own.filter((vote) => Math.abs(vote.offsetSec - offsetSec) <= SAME_SEC);
        const first = own[0];

        if (!first || agreeing.length < MIN_LINES || agreeing.length < MIN_AGREEMENT * own.length) {
            return [];
        }

        const shiftSec = Math.round(offsetSec - delaySec);

        // Both can stand within `SAME_SEC` of the limit, and a move of nothing is no move.
        if (shiftSec <= 0) {
            return [];
        }

        const at = votes.indexOf(first);
        return [
            {
                channel,
                afterSec: votes[at - 1]?.startSec ?? Number.NEGATIVE_INFINITY,
                fromSec: first.startSec,
                untilSec: votes[at + own.length]?.startSec ?? Number.POSITIVE_INFINITY,
                offsetSec,
                shiftSec,
            },
        ];
    });
}

/**
 * Puts final lines back to when they were said. A source can lose a piece of one channel in its sound file and write
 * the final lines of that channel with the time of the short file, while its own words per channel keep the time of the
 * recording. A line whose words stand in one channel's words at another time, steadily over a stretch, moves there, and
 * the transcript is in the order of its times again.
 *
 * Without such a stretch the lines stay as they are, the same array.
 */
export function placeLines(
    transcript: TranscriptEntry[],
    segments: readonly Pick<EvidenceSegment, "startSec" | "endSec" | "channel" | "text">[]
): PlacedLines {
    const said = (channel: Channel) =>
        new WordClock(
            segments.flatMap(({ text, ...one }) => (one.channel === channel && text ? [{ ...one, text }] : []))
        );
    const clocks = { mic: said("mic"), system: said("system") };
    const lines = transcript.map(({ text, startSec }) => ({ words: spokenWords(text), startSec }));
    const votes: Vote[] = lines.flatMap(({ words, startSec }, index) => {
        if (startSec === undefined || words.length < MIN_WORDS) {
            return [];
        }

        const places = (["mic", "system"] as const).flatMap((channel) =>
            clocks[channel].places(words, startSec).map((place) => ({ ...place, channel }))
        );
        const homes = places.filter(isHome);
        const best = (homes.length ? homes : places).toSorted((a, b) => b.share - a.share)[0];
        return best ? [{ index, startSec, channel: best.channel, offsetSec: best.offsetSec }] : [];
    });
    votes.sort((a, b) => a.startSec - b.startSec || a.index - b.index);
    const stretches = (["mic", "system"] as const).flatMap((channel) =>
        stretchesOf(
            channel,
            votes.filter((vote) => vote.channel === channel)
        )
    );

    if (!stretches.length) {
        return { transcript, shifts: [] };
    }

    const sure = new Map(votes.map((vote) => [vote.index, vote]));
    const moved = new Map<Stretch, number[]>();
    const placed = transcript.map((entry, index) => {
        const { words, startSec } = lines[index]!;

        if (startSec === undefined) {
            return entry;
        }

        const vote = sure.get(index);
        const stretch = vote && isHome(vote) ? undefined : placeOf({ words, startSec, stretches, clocks });

        if (!stretch) {
            return entry;
        }

        moved.set(stretch, [...(moved.get(stretch) ?? []), startSec]);
        return shiftedLine(entry, stretch.shiftSec);
    });
    const shifts = [...moved].map(([{ channel, shiftSec }, starts]): LineShift => {
        const sorted = starts.toSorted((a, b) => a - b);
        return { channel, fromSec: sorted[0]!, toSec: sorted.at(-1)!, shiftSec, lines: sorted.length };
    });
    return { transcript: inTimeOrder(placed), shifts: shifts.sort((a, b) => a.fromSec - b.fromSec) };
}

/** What a line without an id of its source is known by. */
export const unnamedLineKey = ({ speakerId, speaker, text }: TranscriptEntry) =>
    `${speakerId}\u0000${speaker}\u0000${text}`;

/**
 * For the lines without an id: the place of each line of `before` in `after`. A line that kept its time is the one
 * there; the rest of the same words go in order, when both have as many. A line that stays unknown is left out.
 */
export function pairedUnnamedLines(
    before: readonly TranscriptEntry[],
    after: readonly TranscriptEntry[]
): Map<number, number> {
    const grouped = (lines: readonly TranscriptEntry[]) =>
        Map.groupBy(
            lines.flatMap((entry, index) => (entry.id === undefined ? [{ entry, index }] : [])),
            ({ entry }) => unnamedLineKey(entry)
        );
    const fresh = grouped(after);
    const paired = new Map<number, number>();

    for (const [key, own] of grouped(before)) {
        const free = [...(fresh.get(key) ?? [])].sort((a, b) => (a.entry.startSec ?? 0) - (b.entry.startSec ?? 0));
        const left = own.filter(({ entry, index }) => {
            const at = free.findIndex((other) => other.entry.startSec === entry.startSec);

            if (at < 0) {
                return true;
            }

            paired.set(index, free.splice(at, 1)[0]!.index);
            return false;
        });

        if (left.length === free.length) {
            left.sort((a, b) => (a.entry.startSec ?? 0) - (b.entry.startSec ?? 0));

            for (const [at, { index }] of left.entries()) {
                paired.set(index, free[at]!.index);
            }
        }
    }

    return paired;
}

/** The segments that a new connection put off their clock, and by how much they moved. */
export interface ReconnectShift {
    fromSec: number;
    toSec: number;
    channel: Channel;
    /** Seconds added to the first and to the last of them, on the recorder's own times. */
    shiftSec: number;
    toShiftSec: number;
    segments: number;
}

/** The sound before a new connection is looked at for this long. */
const BEFORE_RECONNECT_SEC = 180;
/** So many segments must have their words elsewhere before any segment moves. */
const MIN_PLACED = 3;

/**
 * Puts the segments just before a new connection back to when they were said. A recorder that loses sound stamps its
 * segments too early, more so with each piece, and a new connection puts its clock right again. The last minute before
 * it is off by an amount that no other segment shares, so the energy of the channels cannot find it. The final text can:
 * the words of these segments stand in it at the right time.
 *
 * `segments` are on the recorder's own times and `placed` the same ones as far as the energy moved them, in the same
 * order. Only the last segments of a connection move, from the first one whose words stand later, and only when at least
 * three of them have their words in the text, later and later. Without that the answer is `placed` itself.
 */
export function placeBeforeReconnects<
    T extends Pick<EvidenceSegment, "startSec" | "endSec" | "channel" | "text" | "connection">,
>(
    segments: readonly T[],
    placed: readonly T[],
    lines: readonly Pick<TranscriptEntry, "startSec" | "text">[]
): { segments: readonly T[]; shifts: ReconnectShift[] } {
    const moved = [...placed];
    const shifts: ReconnectShift[] = [];
    let clock: WordClock | undefined;

    for (const channel of ["mic", "system"] as const) {
        const own = segments.flatMap((segment, index) => (segment.channel === channel ? [{ segment, index }] : []));

        for (const [at, { segment, index }] of own.entries()) {
            const before = own[at - 1];

            if (!before || (segment.connection ?? 0) <= (before.segment.connection ?? 0)) {
                continue;
            }

            clock ??= new WordClock(
                lines.flatMap(({ text, startSec }) => (startSec === undefined ? [] : [{ text, startSec }]))
            );
            // The new connection is on the right clock, and what was said before it ended before it.
            const limitSec = placed[index]!.startSec;
            const last = own
                .slice(0, at)
                // Only the connection that ended: what an earlier one said says nothing about the clock of this one.
                .filter(
                    (one) =>
                        (one.segment.connection ?? 0) === (before.segment.connection ?? 0) &&
                        one.segment.startSec >= before.segment.startSec - BEFORE_RECONNECT_SEC
                )
                .map((one) => ({ ...one, shiftSec: shiftOf(clock!, one.segment, limitSec) }));
            const isLate = (one: (typeof last)[number]) =>
                one.shiftSec !== undefined &&
                one.segment.startSec + one.shiftSec - placed[one.index]!.startSec > SAME_SEC;
            const standing = last.findLastIndex((one) => one.shiftSec !== undefined && !isLate(one));
            const run = last.slice(last.findIndex((one, i) => i > standing && isLate(one)));
            const found = run.flatMap(({ shiftSec }) => shiftSec ?? []);
            const grows = found.every((shiftSec, i) => i === 0 || shiftSec >= found[i - 1]! - SAME_SEC);

            if (!last.some((one, i) => i > standing && isLate(one)) || found.length < MIN_PLACED || !grows) {
                continue;
            }

            let shiftSec = found[0]!;
            let applied = shiftSec;

            for (const one of run) {
                shiftSec = Math.max(shiftSec, one.shiftSec ?? shiftSec);
                const { startSec, endSec } = one.segment;
                // A segment that the energy put further keeps that place, but nothing that was said before the new
                // connection ends after it began, also a segment whose words stand nowhere.
                const furthest = Math.max(shiftSec, placed[one.index]!.startSec - startSec);
                applied = Math.max(0, Math.min(furthest, limitSec - endSec));
                moved[one.index] = { ...placed[one.index]!, startSec: startSec + applied, endSec: endSec + applied };
            }

            shifts.push({
                fromSec: run[0]!.segment.startSec,
                toSec: run.at(-1)!.segment.startSec,
                channel,
                shiftSec: Math.round(found[0]!),
                toShiftSec: Math.round(applied),
                segments: run.length,
            });
        }
    }

    return shifts.length ? { segments: moved, shifts } : { segments: placed, shifts };
}

/** How much later than its own time the words of a segment stand in the final text, when they stand in one place. */
function shiftOf(clock: WordClock, segment: Pick<EvidenceSegment, "startSec" | "text">, limitSec: number) {
    const words = spokenWords(segment.text ?? "");

    if (words.length < MIN_WORDS) {
        return undefined;
    }

    const places = clock
        .places(words, segment.startSec)
        .filter(({ offsetSec }) => offsetSec > -SAME_SEC && segment.startSec + offsetSec < limitSec);
    return places.length === 1 ? places[0]!.offsetSec : undefined;
}

/** The stretch in which a line was said, when its words fit there better than at its own time. */
function placeOf(options: {
    words: readonly string[];
    startSec: number;
    stretches: readonly Stretch[];
    clocks: Record<Channel, WordClock>;
}): Stretch | undefined {
    const { words, startSec, stretches, clocks } = options;
    let best: { share: number; stretch?: Stretch } = {
        share: Math.max(clocks.mic.shareAt(words, startSec), clocks.system.shareAt(words, startSec)),
    };

    for (const stretch of stretches) {
        if (startSec <= stretch.afterSec || startSec >= stretch.untilSec) {
            continue;
        }

        const share = clocks[stretch.channel].shareAt(words, startSec + stretch.offsetSec);

        if (share > best.share) {
            best = { share, stretch };
        }
    }

    return best.stretch;
}

function shiftedLine(entry: TranscriptEntry, shiftSec: number): TranscriptEntry {
    return {
        ...entry,
        ...(entry.startSec === undefined ? {} : { startSec: entry.startSec + shiftSec }),
        ...(entry.endSec === undefined ? {} : { endSec: entry.endSec + shiftSec }),
    };
}

/** By start, in the old order within a second. A line without a time stays behind the line before it. */
function inTimeOrder(lines: readonly TranscriptEntry[]): TranscriptEntry[] {
    let last = 0;
    return lines
        .map((entry, index) => {
            last = entry.startSec ?? last;
            return { entry, index, at: last };
        })
        .sort((a, b) => a.at - b.at || a.index - b.index)
        .map(({ entry }) => entry);
}

/**
 * Which of `said` already stand in `lines`, by their index. One line alone proves nothing, because people repeat
 * themselves: at least `MIN_REPEATS` lines must stand there at one distance, and then a short line at that distance
 * counts too.
 */
export function standingLines(
    lines: readonly Pick<TranscriptEntry, "startSec" | "text">[],
    said: readonly TimedText[]
): Set<number> {
    const clock = new WordClock(
        lines.flatMap(({ startSec, text }) => (startSec === undefined ? [] : [{ startSec, text }]))
    );
    const asked = said.map(({ text, startSec }) => ({ words: spokenWords(text), startSec }));
    const offsets = asked.flatMap(({ words, startSec }) =>
        words.length < MIN_WORDS ? [] : clock.places(words, startSec).map(({ offsetSec }) => offsetSec)
    );
    const steady = offsets.filter(
        (offset) => offsets.filter((other) => Math.abs(other - offset) <= SAME_SEC).length >= MIN_REPEATS
    );
    return new Set(
        asked.flatMap(({ words, startSec }, index) =>
            steady.some((offset) => clock.shareAt(words, startSec + offset) >= MIN_SHARE) ? [index] : []
        )
    );
}
