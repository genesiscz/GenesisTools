import { type MeetingItem, nextId, type SpeakerAssignment } from "@genesiscz/utils/meetings/record";
import { isRecord } from "@genesiscz/utils/object";
import { sharedInOrder, spokenWords } from "@genesiscz/utils/transcribe/channel-words";
import { pairedUnnamedLines } from "@genesiscz/utils/transcribe/line-places";
import { heardIn, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { parseClock } from "@genesiscz/utils/transcribe/render";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { assignmentChangeSchema } from "./decision-actions";
import { clockMove, movedValue } from "./join-clock";

/** How far from a repeated live line the final line that holds its words can start. */
const SAME_WORDS_SEC = 10;
/** The part of its words that the final line must hold. */
const SAME_WORDS_SHARE = 0.5;

/** What happened to the items of a record, or to the items that its decision journal saved. */
export interface MovedItems {
    /** Items with another time or line number. */
    moved: number;
    /** Ranges that named lines which now stand apart, so each line has an item of its own. */
    split: number;
    /** Suggestions about a repeated line that is gone. Nobody had decided them. */
    dropped: number;
    /** Items that name no line, or a line that is gone, and stay as they are. */
    unplaced: number;
}

export const NO_ITEMS_MOVED: MovedItems = { moved: 0, split: 0, dropped: 0, unplaced: 0 };

interface Span {
    fromSec: number;
    toSec: number;
}

type Placed = { kind: "same" | "unplaced" | "gone" } | { kind: "moved"; items: [MeetingItem, ...MeetingItem[]] };

const isSpan = (value: unknown): value is Span =>
    isRecord(value) && typeof value.fromSec === "number" && typeof value.toSec === "number";

/**
 * The way from the lines of a record's old copy to the same lines at their new places. An item names its lines by a
 * time and often by a line number, so both change, also for a line that kept its time while others moved past it.
 */
export class LineMoves {
    private readonly old: TranscriptLines;
    private readonly now: TranscriptLines;
    /** Old line number to new one; undefined for a line that is gone. */
    private readonly target: ReadonlyArray<number | undefined>;
    /** Old lines that repeated a final one. Their target is that line, which can have another label. */
    private readonly repeats: ReadonlySet<number>;

    constructor(before: readonly TranscriptEntry[], after: readonly TranscriptEntry[]) {
        this.old = new TranscriptLines(before);
        this.now = new TranscriptLines(after);
        const byId = new Map(after.flatMap(({ id }, index) => (id === undefined ? [] : [[id, index] as const])));
        this.repeats = new Set(before.flatMap(({ id }, index) => (id && !byId.has(id) ? [index] : [])));
        const unnamed = pairedUnnamedLines(before, after);
        this.target = before.map(({ id }, index) => {
            if (this.repeats.has(index)) {
                return this.sameWords(before[index]!);
            }

            return id === undefined ? unnamed.get(index) : byId.get(id);
        });
    }

    /** Lines of the old copy that repeated others, and are not in the new one. */
    get repeated(): number {
        return this.repeats.size;
    }

    /** The final line that holds the words of a live line which stood beside it a second time. */
    private sameWords(entry: TranscriptEntry): number | undefined {
        const { startSec, text } = entry;

        if (startSec === undefined) {
            return undefined;
        }

        const words = spokenWords(text);
        const near = this.now.startingBetween(startSec - SAME_WORDS_SEC, startSec + SAME_WORDS_SEC);
        const best = near
            .map((line) => ({ ...line, share: sharedInOrder(words, spokenWords(line.entry.text)) / words.length }))
            // Lines such as "yes" hold the same words: the nearest one in time is the same utterance.
            .sort((a, b) => b.share - a.share || distance(a.entry, startSec) - distance(b.entry, startSec))[0];
        return best && best.share >= SAME_WORDS_SHARE ? best.index : undefined;
    }

    private shift(line: number): number | undefined {
        const from = this.old.entries[line]?.startSec;
        const to = this.now.entries[this.target[line] ?? -1]?.startSec;
        return from === undefined || to === undefined ? undefined : to - from;
    }

    /** The line that starts at a time, else the one that is spoken then. */
    private lineAt(sec: number, line?: number, accept?: (entry: TranscriptEntry) => boolean): number | undefined {
        const found = this.old.resolve({ atSec: sec, ...(line === undefined ? {} : { line }) }, accept);

        if (found.kind !== "none") {
            return found.kind === "found" ? found.index : undefined;
        }

        return this.old
            .startingBetween(sec - 60, sec)
            .filter(({ entry, index }) => (accept?.(entry) ?? true) && (this.old.end(index) ?? 0) > sec)
            .at(-1)?.index;
    }

    /** A span inside one line, a clip for example, with that line. */
    private span<T extends Span>(span: T): T {
        const line = this.lineAt(span.fromSec);
        const by = line === undefined ? 0 : (this.shift(line) ?? 0);
        return by === 0 ? span : { ...span, fromSec: span.fromSec + by, toSec: span.toSec + by };
    }

    /**
     * The items on the new lines. A decision stays on the words it was made on: when a range cannot name the same
     * lines any more, each of them gets the decision by itself.
     */
    items(items: readonly MeetingItem[]): { items: MeetingItem[]; counts: MovedItems; shifts: Map<string, number> } {
        const counts = { ...NO_ITEMS_MOVED };
        const next: MeetingItem[] = [];
        const added: MeetingItem[] = [];
        const parts = new Map<string, string[]>();
        const shifts = new Map<string, number>();

        for (const item of items) {
            const placed = this.place(item);

            if (placed.kind !== "moved") {
                const gone = placed.kind === "gone" && item.status === "suggested";
                counts.dropped += Number(gone);
                counts.unplaced += Number(placed.kind !== "same" && !gone);

                if (gone) {
                    parts.set(item.id, []);
                } else {
                    next.push(item);
                }

                continue;
            }

            const [first, ...rest] = placed.items;
            const ids = [item.id];
            next.push(first);
            counts.moved++;
            counts.split += Number(rest.length > 0);
            const from = startOf(item);

            if (from !== undefined) {
                shifts.set(item.id, startOf(first)! - from);
            }

            for (const one of rest) {
                const id = nextId("i", [...items, ...added]);
                ids.push(id);
                added.push({ ...one, id });
            }

            parts.set(item.id, ids);
        }

        const all = [...next, ...added].map((item) =>
            item.kind === "question" && item.decides.some((id) => parts.has(id))
                ? { ...item, decides: item.decides.flatMap((id) => parts.get(id) ?? [id]) }
                : item
        );
        return { items: all, counts, shifts };
    }

    /** The lines that a person gave to somebody by hand (`assign`), as `items`. */
    assignments(assignments: readonly SpeakerAssignment[], counts: MovedItems): SpeakerAssignment[] {
        const added: SpeakerAssignment[] = [];
        const next = assignments.map((one) => {
            const placed = this.place(rangeOf(one));

            if (placed.kind !== "moved") {
                counts.unplaced += Number(placed.kind !== "same");
                return one;
            }

            const [first, ...rest] = placed.items.map((item) => assignmentOf(one, item));
            counts.moved++;
            counts.split += Number(rest.length > 0);

            for (const part of rest) {
                added.push({ ...part, id: nextId("a", [...assignments, ...added]) });
            }

            return first!;
        });
        return [...next, ...added];
    }

    /** One entry of the decision journal: the items that an Undo puts back, and the lines that a decision named. */
    journalEntry(entry: unknown, counts: MovedItems): unknown {
        if (!isRecord(entry)) {
            return entry;
        }

        const changes = Array.isArray(entry.changes)
            ? entry.changes.map((change: unknown) =>
                  isRecord(change)
                      ? {
                            ...change,
                            ...("before" in change ? { before: this.snapshot(change.before, counts) } : {}),
                            ...("after" in change ? { after: this.snapshot(change.after, counts) } : {}),
                        }
                      : change
              )
            : undefined;
        const assignments = Array.isArray(entry.assignments)
            ? entry.assignments.map((change: unknown) => {
                  const parsed = assignmentChangeSchema.safeParse(change);

                  if (!parsed.success) {
                      return change;
                  }

                  const { id, before, after } = parsed.data;
                  // A split range has no single place to go back to: the entry keeps it, and the Undo says so.
                  const moved = (one: SpeakerAssignment) => {
                      // A split range is not kept here, so only a move that stays is counted.
                      const own = { ...NO_ITEMS_MOVED };
                      const parts = this.assignments([one], own);

                      if (parts.length !== 1) {
                          counts.unplaced++;
                          return one;
                      }

                      counts.moved += own.moved;
                      counts.unplaced += own.unplaced;
                      return parts[0];
                  };
                  return {
                      id,
                      ...(before ? { before: moved(before) } : {}),
                      ...(after ? { after: moved(after) } : {}),
                  };
              })
            : undefined;
        const action = isRecord(entry.action) ? { ...entry.action } : undefined;

        for (const key of ["findings", "lines"]) {
            const points = action?.[key];

            if (action && Array.isArray(points)) {
                action[key] = points.map((point: unknown) => this.point(point, counts));
            }
        }

        return {
            ...entry,
            ...(changes ? { changes } : {}),
            ...(assignments ? { assignments } : {}),
            ...(action ? { action } : {}),
        };
    }

    private snapshot(value: unknown, counts: MovedItems): unknown {
        if (!isRecord(value) || typeof value.kind !== "string") {
            return value;
        }

        // The journal's schema holds whole items; its reader checks them again.
        const placed = this.place(value as unknown as MeetingItem);

        if (placed.kind === "moved" && placed.items.length === 1) {
            counts.moved++;
            return placed.items[0];
        }

        counts.unplaced += Number(placed.kind !== "same");
        return value;
    }

    /** A finding that an `add` saved, or a line that an `assign` named. */
    private point(value: unknown, counts: MovedItems): unknown {
        if (!isRecord(value)) {
            return value;
        }

        const at = [value.atSec, value.from, value.at]
            .map((one) => (typeof one === "string" ? parseClock(one) : one))
            .find((one) => typeof one === "number");

        if (typeof at !== "number") {
            return value;
        }

        const { label } = value;
        const line = this.lineAt(
            at,
            typeof value.line === "number" ? value.line : undefined,
            typeof label === "string" ? (entry) => entry.speaker === label : undefined
        );
        const by = line === undefined ? undefined : this.shift(line);

        if (line === undefined || by === undefined) {
            counts.unplaced++;
            return value;
        }

        const moved = by === 0 ? value : movedValue({ findings: [value] }, clockMove(by * 1000)).findings[0]!;
        const next = typeof value.line === "number" ? { ...moved, line: this.target[line] } : moved;
        counts.moved += Number(by !== 0 || next.line !== value.line);
        return next;
    }

    /** An answer of a listening round names the item and its old time. */
    answerEvent(event: unknown, shifts: ReadonlyMap<string, number>): unknown {
        const by = isRecord(event) && typeof event.item === "string" ? shifts.get(event.item) : undefined;
        return by ? movedValue(event, clockMove(by * 1000)) : event;
    }

    private place(item: MeetingItem): Placed {
        const fromSec = startOf(item);

        if (fromSec === undefined) {
            // A term without a time of its own can still name lines.
            return this.unlessSame(item, this.references(item));
        }

        const lines = this.linesOf(item, fromSec);
        const kept = lines.filter((line) => this.target[line] !== undefined);

        if (!lines.length || !kept.length) {
            return { kind: lines.length ? "gone" : "unplaced" };
        }

        if (item.status === "suggested" && lines.every((line) => this.repeats.has(line))) {
            // The final line has its own suggestions.
            return { kind: "gone" };
        }

        if (item.kind === "question") {
            return this.unlessSame(item, this.question(item, kept));
        }

        const [first] = kept;
        const by = this.shift(first!)!;
        const together = kept.every((line) => this.shift(line) === by && !this.repeats.has(line));

        if ((item.kind !== "speaker-range" && item.kind !== "label") || item.fromSec === item.toSec) {
            return kept.length === 1 || together
                ? this.unlessSame(item, this.onLine(item, first!))
                : { kind: "unplaced" };
        }

        if (together) {
            const whole = this.onLine(item, first!);
            const names = this.now
                .startingBetween(item.fromSec + by, item.toSec + by)
                .filter(({ entry }) => entry.speaker === item.label)
                .map(({ index }) => index);
            const same = new Set(kept.map((line) => this.target[line]));

            if (names.length === same.size && names.every((index) => same.has(index))) {
                return this.unlessSame(item, whole);
            }
        }

        const [own, ...others] = kept.map((line): MeetingItem => {
            const at = this.old.entries[line]!.startSec!;
            const one = { ...item, fromSec: at, toSec: at, evidence: { ...item.evidence, transcriptLine: line } };
            return this.onLine(one, line);
        });
        return { kind: "moved", items: [own!, ...others] };
    }

    private unlessSame(item: MeetingItem, next: MeetingItem): Placed {
        return Bun.deepEquals(item, next) ? { kind: "same" } : { kind: "moved", items: [next] };
    }

    /** The old lines an item is about. */
    private linesOf(item: MeetingItem, fromSec: number): number[] {
        const line = item.evidence?.transcriptLine;
        const address = typeof line === "number" ? line : undefined;
        const label = item.kind === "speaker-range" || item.kind === "label" ? item.label : undefined;
        const heard = "heard" in item ? item.heard : undefined;
        const named = (entry: TranscriptEntry) => label === undefined || entry.speaker === label;

        if (label !== undefined && "toSec" in item && item.toSec > fromSec) {
            return this.old
                .startingBetween(fromSec, item.toSec)
                .filter(({ entry }) => named(entry))
                .map(({ index }) => index);
        }

        const exact = heard
            ? this.lineAt(fromSec, address, (entry) => named(entry) && heardIn(entry.text, heard).length > 0)
            : undefined;
        const found = exact ?? this.lineAt(fromSec, address, named);

        if (found !== undefined) {
            return [found];
        }

        // Several lines start in that second. They tell the way when they go together.
        const several = this.old.at(fromSec, named);
        return several.kind === "ambiguous" ? several.indexes : [];
    }

    /** The item with every time and line number in it moved with its line. */
    private onLine<T extends MeetingItem>(item: T, line: number): T {
        const by = this.shift(line)!;
        const next = by === 0 ? item : movedValue(item, clockMove(by * 1000));
        const evidence = item.evidence && {
            ...next.evidence,
            ...this.addresses(item.evidence),
            ...(typeof item.evidence.transcriptLine === "number" ? { transcriptLine: this.target[line] } : {}),
        };
        const reach = this.reachOf(item);
        const label =
            (item.kind === "speaker-range" || item.kind === "label") && this.repeats.has(line)
                ? { label: this.now.entries[this.target[line]!]!.speaker }
                : {};
        return { ...next, ...label, ...(evidence ? { evidence } : {}), ...(reach ? { reach } : {}) };
    }

    /** The lines that an item without a time of its own names. */
    private references<T extends MeetingItem>(item: T): T {
        const line = item.evidence?.transcriptLine;
        const evidence = item.evidence && {
            ...item.evidence,
            ...this.addresses(item.evidence),
            ...(typeof line === "number" ? { transcriptLine: this.target[line] ?? line } : {}),
        };
        const reach = this.reachOf(item);
        return { ...item, ...(evidence ? { evidence } : {}), ...(reach ? { reach } : {}) };
    }

    /** The lines that a term's spelling reaches, on their new places. */
    private reachOf(item: MeetingItem) {
        if (item.kind !== "term" || !item.reach?.lines) {
            return undefined;
        }

        return {
            ...item.reach,
            lines: item.reach.lines.map((one) => {
                const own = this.lineAt(one.atSec, one.line);
                const shift = own === undefined ? undefined : this.shift(own);
                return own === undefined || shift === undefined
                    ? one
                    : {
                          ...one,
                          atSec: one.atSec + shift,
                          ...(one.line === undefined ? {} : { line: this.target[own] }),
                      };
            }),
        };
    }

    /** The parts of an item's evidence that name other lines than its own: examples of a word, reasons of a name. */
    private addresses(evidence: Record<string, unknown>): Record<string, unknown> {
        const examples = Array.isArray(evidence.examples)
            ? evidence.examples.map((one: unknown) => {
                  const line = isRecord(one) && typeof one.atSec === "number" ? this.lineAt(one.atSec) : undefined;
                  const by = line === undefined ? undefined : this.shift(line);
                  return isRecord(one) && typeof one.atSec === "number" && by ? { ...one, atSec: one.atSec + by } : one;
              })
            : undefined;
        const { witnesses } = evidence;
        const words = isRecord(witnesses) && isRecord(witnesses.words) ? witnesses.words : undefined;
        const reasons = Array.isArray(words?.reasons)
            ? words.reasons.map((one: unknown) =>
                  isRecord(one) && Array.isArray(one.lines)
                      ? {
                            ...one,
                            lines: one.lines.map((line: unknown) =>
                                typeof line === "number" ? (this.target[line] ?? line) : line
                            ),
                        }
                      : one
              )
            : undefined;
        return {
            ...(examples ? { examples } : {}),
            ...(reasons && isRecord(witnesses) ? { witnesses: { ...witnesses, words: { ...words, reasons } } } : {}),
        };
    }

    /** A question can be about a voice in the whole meeting: each clip goes with its own line, the span holds them. */
    private question<T extends Extract<MeetingItem, { kind: "question" }>>(item: T, lines: readonly number[]): T {
        const last = this.lineAt(item.toSec);
        const by = this.shift(lines[0]!)!;
        const ends = [item.fromSec + by, item.toSec + ((last === undefined ? undefined : this.shift(last)) ?? by)];
        const spans = (value: unknown): unknown => {
            if (isSpan(value)) {
                return this.span(value);
            }

            return isRecord(value)
                ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, spans(one)]))
                : value;
        };
        const evidence = item.evidence && {
            ...item.evidence,
            ...("review" in item.evidence ? { review: spans(item.evidence.review) } : {}),
            ...this.addresses(item.evidence),
            ...(typeof item.evidence.transcriptLine === "number"
                ? { transcriptLine: this.target[item.evidence.transcriptLine] ?? this.target[lines[0]!] }
                : {}),
        };
        const clip = item.clip && this.span(item.clip);

        // A span that held its clip holds it on the new places too, also when the two moved apart.
        if (clip && item.clip!.fromSec >= item.fromSec && item.clip!.toSec <= item.toSec) {
            ends.push(clip.fromSec, clip.toSec);
        }

        return {
            ...item,
            fromSec: Math.min(...ends),
            toSec: Math.max(...ends),
            ...(clip ? { clip } : {}),
            ...(evidence ? { evidence } : {}),
        };
    }
}

const distance = ({ startSec }: TranscriptEntry, fromSec: number) => Math.abs((startSec ?? Infinity) - fromSec);

type SpeakerRange = Extract<MeetingItem, { kind: "speaker-range" }>;

/** An assignment names its lines as a confirmed range does. */
function rangeOf({ id, label, fromSec, toSec, at, transcriptLine }: SpeakerAssignment): SpeakerRange {
    return {
        kind: "speaker-range",
        id,
        label,
        fromSec,
        toSec,
        status: "confirmed",
        confidence: 1,
        rules: [],
        suggestedAt: at,
        evidence: transcriptLine === undefined ? {} : { transcriptLine },
    };
}

function assignmentOf(assignment: SpeakerAssignment, item: MeetingItem): SpeakerAssignment {
    if (item.kind !== "speaker-range") {
        return assignment;
    }

    const line = item.evidence?.transcriptLine;
    const { label, fromSec, toSec } = item;
    return { ...assignment, label, fromSec, toSec, ...(typeof line === "number" ? { transcriptLine: line } : {}) };
}

function startOf(item: MeetingItem): number | undefined {
    return "fromSec" in item ? item.fromSec : item.atSec;
}
