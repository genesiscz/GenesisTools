import { applyDictionary, type DictionaryNotes, type ResolvedDictionary } from "./dictionary";
import { heardIn, heardPattern, type LineAddress, type LineLookup, TranscriptLines } from "./lines";
import { formatClock } from "./render";
import { sameName } from "./speakers";
import { type TermFix, termFixPattern, termFixReplacement } from "./terms";
import type { TranscriptEntry } from "./types";

/** Corrections a person confirmed, in the shape a transcript needs. Labels are the source's own labels. */
export interface TranscriptCorrections {
    /**
     * Local speech to hide: the source line at `line` when that address still holds the heard text, else the one line
     * in the range that is exactly the heard text. Two such lines are reported ambiguous, never both removed.
     */
    removals?: Array<{ item: string; fromSec: number; toSec: number; heard: string; line?: number }>;
    /** Renames for the whole meeting: source label → name. */
    labels?: Record<string, string>;
    /** Lines of `label` from `fromSec` to `toSec` (inclusive) belong to `speaker`. */
    ranges?: Array<{
        label: string;
        fromSec: number;
        toSec: number;
        speaker: string;
        item?: string;
        /** The source line's index when two lines of `label` start in the range's one second: only that line moves. */
        line?: number;
        /** A direct assignment wins over a join's voice, matching any source line the join absorbed. */
        overrideJoin?: boolean;
        /**
         * The range names its lines only as a guess with this confidence (`[Name: 60 %]`): it wins them over weaker
         * ranges, and the reader still sees that nobody decided the name.
         */
        guess?: number;
        /** Nobody decided the range, so it names no line that `refused` took its person off. */
        refusable?: boolean;
    }>;
    /**
     * People whom somebody took off lines of `label` ("not this person"). No guess names one of them there, and a label
     * that is such a name shows as open: `[unclear: not Alice Example]`.
     */
    refused?: Array<{ label: string; fromSec: number; toSec: number; line?: number; people: string[] }>;
    /**
     * The line starting at `atSec` (at index `line` of the source transcript, when known) lost its first word to the
     * line before; `speaker` says the voice of that line, and `guess` is its confidence when that is only a guess.
     */
    joins?: Array<{ atSec: number; line?: number; speaker?: string; guess?: number; joined?: string; item?: string }>;
    terms?: Array<TermFix & { line?: number; lines?: Array<{ atSec: number; line?: number }>; item?: string }>;
    /** Marks on one passage of one line: a meaning after it, or the document text it reads aloud. */
    marks?: TranscriptMark[];
    dictionary?: ResolvedDictionary;
    /** How the dictionary writes expansions and meanings: `sup` for Markdown, `inline` (the default) elsewhere. */
    notes?: DictionaryNotes;
    /** Passages nobody decided yet: each is written as `[<label>: "<raw>"; 1) … 2) …]` instead of a guess. */
    unclear?: { label: string; passages: UnclearPassage[] };
}

/**
 * An open question in the transcript. With `speaker` it is the voice of that label's lines in the range; with `heard`
 * it is those words in the range's lines. `readings` are the answers on offer.
 */
export interface UnclearPassage {
    fromSec: number;
    toSec: number;
    speaker?: string;
    /** The label as the mark shows it, where it differs from the source's own (a merged person's present name). */
    shownSpeaker?: string;
    /** The source line's index when the passage is one line of two that start in its second. */
    line?: number;
    heard?: string;
    readings: string[];
    /** A speaker proposal (a question's, or a rule's under the apply threshold), shown as a guess (`[Name: 60 %]`). */
    guess?: { name: string; confidence?: number };
    /**
     * An open question's passage: someone asked about the line, so it doubts the line's label and marks the line even
     * where its guess names the person the label already gives.
     */
    asked?: boolean;
    /** A withheld attribution disputes the label even if the review queue deferred its question. */
    doubtsLabel?: boolean;
}

/** A mark on the passage `heard` of the line that starts at `atSec`. */
export interface TranscriptMark {
    atSec: number;
    /** The line's index in the source transcript, when known: it tells apart two lines that start in one second. */
    line?: number;
    heard: string;
    item?: string;
    /** Shown after the words: `lomeno type <sup>(`/{type}`)</sup>`. */
    meaning?: string;
    /** The passage reads this document text aloud: the text replaces the words, with its source. */
    quote?: { text: string; source: string };
}

/** How a mark is written: a Markdown quote block and a superscript, or parentheses and quotation marks in plain text. */
function writtenMark(mark: TranscriptMark, notes: DictionaryNotes): string {
    if (mark.quote) {
        return notes === "sup"
            ? `\n\n> ${mark.quote.text} <sup>(${mark.quote.source})</sup>\n\n`
            : `„${mark.quote.text}“ (${mark.quote.source})`;
    }

    // The transcript adds the backticks itself, so a meaning written with its own is not wrapped twice.
    const meaning = (mark.meaning ?? "").trim().replace(/^`+([\s\S]*?)`+$/, "$1");
    return notes === "sup" ? `${mark.heard} <sup>(\`${meaning}\`)</sup>` : `${mark.heard} (${meaning})`;
}

/** A complete unclear mark supplied as the final reading, on the configured language's label. */
const ANONYMOUS_SPEAKER = /^(?:speaker|unknown|mluvčí|rečník|hovoriaci|neznámý|neznámy)(?:[\s_:-]*\d+)?$/iu;

/** A source's label for nobody in particular (`Speaker 5`): not a name. */
export function isAnonymousSpeaker(label: string): boolean {
    return ANONYMOUS_SPEAKER.test(label);
}

export function isUnclearMarker(text: string, label: string): boolean {
    return text.startsWith(`[${label}:`) && text.endsWith("]");
}

/** `[Name: 60 %]`: a guessed name with its confidence, or `[Name]` with none. */
export function guessMarker(name: string, confidence: number | undefined): string {
    return confidence === undefined ? `[${name}]` : `[${name}: ${Math.round(confidence * 100)} %]`;
}

function passageMarker(label: string, raw: string, passage: UnclearPassage): string {
    if (passage.guess) {
        return guessMarker(passage.guess.name, passage.guess.confidence);
    }

    return unclearMarker(label, raw, passage.readings);
}

/** `[nejasné: "Speaker 5"; 1) Alice 2) Carol]`: the raw text, then each reading, so the reader sees what is open. */
export function unclearMarker(label: string, raw: string, readings: string[]): string {
    if (readings.length === 1 && isUnclearMarker(readings[0]!, label)) {
        return readings[0]!;
    }

    const listed = readings.map((reading, index) => `${index + 1}) ${reading}`).join(" ");
    return `[${label}: "${raw}"${listed ? `; ${listed}` : ""}]`;
}

function inRange(line: TranscriptEntry, passage: { fromSec: number; toSec: number }): boolean {
    return line.startSec !== undefined && line.startSec >= passage.fromSec && line.startSec <= passage.toSec;
}

/** What became of one decided item: applied to its lines, its words or line not found, two lines, or covered by another item. */
export type CorrectionOutcome = { item: string } & (
    | { status: "applied"; lines: LineAddress[] }
    | { status: "not-found"; reason: string }
    | { status: "ambiguous"; lines: LineAddress[]; reason: string }
    | { status: "shadowed"; by: string; reason: string }
);

export interface CorrectionsApplied {
    entries: TranscriptEntry[];
    /**
     * The lines of `entries` a range, an assignment or a join's voice named. Their speaker is decided even where the
     * name is also a source label, so a reader never counts them as lines the source labelled.
     */
    named: ReadonlySet<TranscriptEntry>;
    /**
     * The lines of `entries` shown as a guess while their question is open (`[Name: 60 %]`), with the person guessed.
     * Their speaker is a mark, not a decided name, so a reader keeps them apart from the people.
     */
    guessed: ReadonlyMap<TranscriptEntry, string>;
    /**
     * Each line of `entries` with its index in the source lines, so a reader finds a line's own decisions even when two
     * lines start in one second and carry no id.
     */
    sources: ReadonlyMap<TranscriptEntry, number>;
    /** Local speech lines a confirmed removal hid. */
    removed: number;
    /** One per correction that names its item, in the order the corrections were given. */
    outcomes: CorrectionOutcome[];
    labels: number;
    ranges: number;
    joins: number;
    terms: number;
    fixes: number;
    spoken: number;
    fuzzy: number;
    expansions: number;
    meanings: number;
    marks: number;
    unclear: number;
}

function firstWord(text: string): { word: string; rest: string } {
    const match = /^(\S+)\s*([\s\S]*)$/.exec(text.trim());
    return match ? { word: match[1]!, rest: match[2]! } : { word: "", rest: "" };
}

function bareWord(word: string): string {
    return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
}

/** The narrow lookup (lines that fit the item) when it names any line, else the wide one (any line at the time). */
function narrowed(narrow: LineLookup, wide: LineLookup): LineLookup {
    return narrow.kind === "none" ? wide : narrow;
}

/**
 * The line after a join's cut. The joined word ends with that line's first word, which tells apart two lines in
 * one second; with no line that fits, the one line at the time.
 */
export function joinLine(source: TranscriptLines, join: { atSec: number; line?: number; joined?: string }): LineLookup {
    const joined = join.joined?.toLowerCase();
    const explicit = source.resolve(join);

    // An address that still names its line decides: a join that does not fit it is not moved to its neighbour.
    if (join.line !== undefined && explicit.kind === "found" && explicit.index === join.line) {
        const word = bareWord(firstWord(source.entries[explicit.index]!.text).word);
        return explicit.index > 0 && (joined === undefined || (word !== "" && joined.endsWith(word)))
            ? explicit
            : { kind: "none" };
    }

    return narrowed(
        source.resolve(join, (entry, index) => {
            const word = bareWord(firstWord(entry.text).word);
            return index > 0 && joined !== undefined && word !== "" && joined.endsWith(word);
        }),
        source.resolve(join, (_entry, index) => index > 0)
    );
}

/** The line at an anchor that holds the heard words; with none that holds them, the one line at the time. */
export function heardLineAt(
    source: TranscriptLines,
    anchor: { atSec: number; line?: number },
    heard: string | RegExp
): LineLookup {
    const pattern =
        typeof heard === "string" ? heardPattern(heard, "iu") : new RegExp(heard.source, heard.flags.replace("g", ""));
    const explicit = source.resolve(anchor);

    // An address that still names its line decides: heard words missing there are not looked for in another line.
    if (anchor.line !== undefined && explicit.kind === "found" && explicit.index === anchor.line) {
        return pattern.test(source.entries[explicit.index]!.text) ? explicit : { kind: "none" };
    }

    return narrowed(
        source.resolve(anchor, (entry) => pattern.test(entry.text)),
        source.resolve(anchor)
    );
}

/** A line before a cut starts at most this long before the line after it. */
const CUT_BEFORE_SEC = 5;

/**
 * The line a cut word starts in: the nearest earlier line whose last word begins the joined word (another voice may
 * sit between them when two lines start in one second), else the line just before.
 */
function lineBeforeCut(
    lines: TranscriptEntry[],
    index: number,
    joined: string | undefined
): TranscriptEntry | undefined {
    const earlier = lines.slice(0, index).filter((entry) => entry.text.trim());
    const startSec = lines[index]?.startSec;
    const word = joined?.toLowerCase();
    const starts = earlier.findLast((entry) => {
        const last = bareWord(entry.text.trim().split(/\s+/).at(-1) ?? "");
        const near =
            startSec === undefined || entry.startSec === undefined || startSec - entry.startSec <= CUT_BEFORE_SEC;
        return near && word !== undefined && last !== "" && word.startsWith(last);
    });

    return starts ?? earlier.at(-1);
}

/**
 * Applies the corrections in a fixed order, each on the source's own labels: joins first (they move a word between
 * two lines), then ranges, then open speaker questions, then renames, then quote and meaning marks, then term fixes,
 * then the dictionary, then open words. Each item's line is found by its address (index plus start) in the source
 * lines; two lines in one second that both fit are reported as ambiguous, never guessed.
 */
export function applyCorrections(entries: TranscriptEntry[], corrections: TranscriptCorrections): CorrectionsApplied {
    const source = new TranscriptLines(entries);
    const all = entries.map((entry) => ({ ...entry }));
    let lines = all;
    const indexOf = new Map(all.map((line, index) => [line, index]));
    const outcomes: CorrectionOutcome[] = [];
    const counts = {
        removed: 0,
        labels: 0,
        ranges: 0,
        joins: 0,
        terms: 0,
        fixes: 0,
        spoken: 0,
        fuzzy: 0,
        expansions: 0,
        meanings: 0,
        marks: 0,
        unclear: 0,
    };
    const addressOf = (line: TranscriptEntry): LineAddress[] => {
        const address = source.address(indexOf.get(line) ?? -1);
        return address ? [address] : [];
    };
    const at = (sec: number) => formatClock(sec);
    const ambiguous = (item: string, found: { indexes: number[] }, what: string, sec: number): CorrectionOutcome => ({
        item,
        status: "ambiguous",
        lines: found.indexes.flatMap((index) => source.address(index) ?? []),
        reason: `${found.indexes.length} lines start at ${at(sec)}${what}`,
    });

    // Local speech goes first, by its source line: a join after it would move its first word into the line before, and
    // the dictionary replaces the line objects a later match would look for. A removed line is emptied, so every
    // later stage skips it and the filter after the joins drops it.
    const removed = new Set<TranscriptEntry>();

    for (const removal of corrections.removals ?? []) {
        const found = removalLine(source, removal);

        if (found.kind !== "found") {
            outcomes.push(
                found.kind === "ambiguous"
                    ? ambiguous(removal.item, found, ` with "${removal.heard}"`, removal.fromSec)
                    : { item: removal.item, status: "not-found", reason: "no matching local speech line" }
            );
            continue;
        }

        const line = all[found.index]!;

        if (!removed.has(line)) {
            removed.add(line);
            line.text = "";
            counts.removed += 1;
        }

        outcomes.push({ item: removal.item, status: "applied", lines: addressOf(line) });
    }

    // Ranges name the source's labels: each line is matched by the label it came with, so a line a range moved to a
    // name that is also a label ("Alice Example") is not moved again by that label's ranges. A join that names the
    // voice settles its line unless an explicit assignment overrides it.
    const sourceLabel = new Map(lines.map((line) => [line, line.speaker]));
    // The time a range reads for a line: a line a join glued a word onto keeps the time of the line the word came
    // from, so the range that covers the following line's voice covers the joined line too.
    const attributionTime = new Map(lines.map((line) => [line, line.startSec]));
    // The same for the source line a range addresses by its index.
    const attributionLine = new Map(lines.map((line) => [line, indexOf.get(line)]));
    const joinedOrigins =
        corrections.joins?.length && corrections.ranges?.some((range) => range.overrideJoin)
            ? new Map(
                  lines.map((line) => [line, [{ label: line.speaker, atSec: line.startSec, line: indexOf.get(line) }]])
              )
            : undefined;
    const voiced = new Map<TranscriptEntry, string | undefined>();
    /** The confidence of a voice that a join gave its line only as a guess; the last join of the line says it. */
    const joinGuess = new Map<TranscriptEntry, number>();
    const ranged = new Set<TranscriptEntry>();
    /** The range item that set each line's voice last; a later range over the same line takes it over. */
    const rangeOwner = new Map<TranscriptEntry, string>();
    /** The confidence of the range that set each line's voice last, when that range names it only as a guess. */
    const rangeGuess = new Map<TranscriptEntry, number>();
    /**
     * The names each line carries plainly: its label's (after a rename) while no passage doubts it, and the ones ranges
     * naming plainly gave it. A later guess for one of them stays plain: a suggestion that agrees with the line makes
     * it no less certain.
     */
    const plainNames = new Map<TranscriptEntry, Set<string>>();
    const carries = (line: TranscriptEntry, name: string) => plainNames.get(line)?.has(name.normalize("NFC")) === true;
    const refuses = (line: TranscriptEntry, name: string) => {
        const sec = attributionTime.get(line);
        return (
            sec !== undefined &&
            corrections.refused?.some(
                (one) =>
                    one.label === sourceLabel.get(line) &&
                    one.fromSec <= sec &&
                    one.toSec >= sec &&
                    (one.line === undefined || one.line === attributionLine.get(line)) &&
                    one.people.some((person) => sameName(person, name))
            ) === true
        );
    };

    for (const join of corrections.joins ?? []) {
        const found = joinLine(source, join);

        if (found.kind !== "found") {
            if (join.item) {
                outcomes.push(
                    found.kind === "ambiguous"
                        ? ambiguous(join.item, found, ", and the join fits both", join.atSec)
                        : { item: join.item, status: "not-found", reason: `no line after a cut at ${at(join.atSec)}` }
                );
            }

            continue;
        }

        const line = all[found.index]!;

        if (removed.has(line)) {
            if (join.item) {
                outcomes.push({
                    item: join.item,
                    status: "not-found",
                    reason: "the line after the cut is removed local speech",
                });
            }

            continue;
        }

        const before = lineBeforeCut(all, found.index, join.joined);

        if (!before) {
            if (join.item) {
                outcomes.push({ item: join.item, status: "not-found", reason: "no preceding nonempty line" });
            }

            continue;
        }

        // A cut word ("dot" | "áhnu") is glued back; a sentence cut between two whole words keeps its space.
        const { word, rest } = firstWord(line.text);
        const between = join.joined && /\s/.test(join.joined) ? " " : "";
        before.text = `${before.text.trimEnd()}${between}${word}`;
        before.speaker = join.speaker ?? line.speaker;
        sourceLabel.set(before, sourceLabel.get(line) ?? line.speaker);
        attributionTime.set(before, attributionTime.get(line));
        attributionLine.set(before, attributionLine.get(line));
        if (joinedOrigins) {
            joinedOrigins.set(before, [...(joinedOrigins.get(before) ?? []), ...(joinedOrigins.get(line) ?? [])]);
        }

        if (join.speaker) {
            voiced.set(before, join.item);
        }

        if (join.speaker && join.guess !== undefined) {
            joinGuess.set(before, join.guess);
        } else {
            joinGuess.delete(before);
        }

        line.text = rest;
        counts.joins += 1;

        if (join.item) {
            outcomes.push({ item: join.item, status: "applied", lines: [...addressOf(before), ...addressOf(line)] });
        }
    }

    lines = lines.filter((line) => line.text.trim());

    const speakerPassages = (corrections.unclear?.passages ?? []).filter((passage) => passage.speaker !== undefined);
    const passageCovers = (passage: UnclearPassage, line: TranscriptEntry) =>
        sourceLabel.get(line) === passage.speaker &&
        inRange(line, passage) &&
        (passage.line === undefined || indexOf.get(line) === passage.line);

    // A speaker passage with no guess doubts the label of its lines (a label that tracks no one person, a range that
    // says the label is wrong), and so does an open question; any other label names its lines plainly.
    for (const line of lines) {
        const label = sourceLabel.get(line) ?? line.speaker;
        const doubted = speakerPassages.some(
            (passage) =>
                (passage.guess === undefined || passage.asked || passage.doubtsLabel) && passageCovers(passage, line)
        );

        if (!doubted) {
            plainNames.set(line, new Set([(corrections.labels?.[label] ?? label).normalize("NFC")]));
        }
    }

    // An assignment below takes the line over, as it does for a line that a range names.
    for (const line of lines) {
        const guess = joinGuess.get(line);
        if (guess !== undefined && !carries(line, line.speaker)) {
            rangeGuess.set(line, guess);
        }
    }

    for (const range of corrections.ranges ?? []) {
        const labelled = lines.filter((line) => {
            if (range.overrideJoin && joinedOrigins) {
                return joinedOrigins
                    .get(line)
                    ?.some(
                        (origin) =>
                            origin.label === range.label &&
                            origin.atSec !== undefined &&
                            origin.atSec >= range.fromSec &&
                            origin.atSec <= range.toSec &&
                            (range.line === undefined || origin.line === range.line)
                    );
            }
            const sec = attributionTime.get(line);
            return (
                sourceLabel.get(line) === range.label &&
                sec !== undefined &&
                sec >= range.fromSec &&
                sec <= range.toSec &&
                (range.line === undefined || attributionLine.get(line) === range.line)
            );
        });
        const moved = labelled.filter(
            (line) => (range.overrideJoin || !voiced.has(line)) && !(range.refusable && refuses(line, range.speaker))
        );

        for (const line of moved) {
            line.speaker = range.speaker;
            ranged.add(line);
            rangeOwner.set(line, range.item ?? "later range");
            // A guess on a line that its label or a weaker range names plainly for the same person keeps the plain
            // name: that evidence backs the name on its own, so the line shows no less certainty than it has.
            if (range.guess === undefined) {
                plainNames.set(line, new Set([...(plainNames.get(line) ?? []), range.speaker.normalize("NFC")]));
                rangeGuess.delete(line);
            } else if (carries(line, range.speaker)) {
                rangeGuess.delete(line);
            } else {
                rangeGuess.set(line, range.guess);
            }
            counts.ranges += 1;
        }

        if (!range.item) {
            continue;
        }

        const by = labelled.map((line) => voiced.get(line)).find((item) => item !== undefined);
        const nowhere =
            labelled.length > 0
                ? `somebody said that ${range.speaker} does not speak there`
                : `no line ${range.line === undefined ? "" : `${range.line} `}of "${range.label}" from ${at(range.fromSec)} to ${at(range.toSec)}`;
        outcomes.push(
            moved.length > 0
                ? { item: range.item, status: "applied", lines: moved.flatMap(addressOf) }
                : by
                  ? { item: range.item, status: "shadowed", by, reason: `${by} gave its lines a voice` }
                  : { item: range.item, status: "not-found", reason: nowhere }
        );
    }

    // A range's outcome lists only the lines it still owns at the end; one whose every line a later range took is shadowed.
    const rangeItems = new Set(corrections.ranges?.flatMap((range) => (range.item ? [range.item] : [])) ?? []);

    for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status !== "applied" || !rangeItems.has(outcome.item)) {
            continue;
        }

        const surviving = outcome.lines.filter((address) => rangeOwner.get(all[address.index]!) === outcome.item);

        if (surviving.length > 0) {
            outcome.lines = surviving;
        } else {
            const by = rangeOwner.get(all[outcome.lines[0]!.index]!) ?? "later range";
            outcomes[index] = { item: outcome.item, status: "shadowed", by, reason: `${by} replaced its assignments` };
        }
    }

    const unclearLabel = corrections.unclear?.label ?? "";

    // An open speaker question replaces the source label it is about, before renames could hide it. A line a range or
    // a join already gave a voice is decided, whatever it is called now, and a line is marked once: the first passage wins.
    const speakerMarked = new Set<TranscriptEntry>();
    let guessed = new Map<TranscriptEntry, string>();

    // A line whose winning range names it only as a guess shows the guess; it stays decided for the passages below.
    for (const [line, confidence] of rangeGuess) {
        guessed.set(line, line.speaker);
        line.speaker = guessMarker(line.speaker, confidence);
        line.guess = true;
        // No range of its own says how sure the name of a joined line is.
        if (voiced.has(line)) {
            line.confidence = confidence;
        }
    }

    const refusedLabels = new Map(
        lines.flatMap((line) => {
            const label = sourceLabel.get(line) ?? line.speaker;
            const name = corrections.labels?.[label] ?? label;
            return refuses(line, name) ? [[line, name] as const] : [];
        })
    );

    for (const passage of corrections.unclear?.passages ?? []) {
        for (const line of lines) {
            const open =
                passage.speaker !== undefined &&
                !(passage.guess ? refuses(line, passage.guess.name) : refusedLabels.has(line)) &&
                !ranged.has(line) &&
                !voiced.has(line) &&
                !speakerMarked.has(line) &&
                passageCovers(passage, line);

            if (open) {
                speakerMarked.add(line);
                // A guess for the person the line's undoubted label already names leaves the plain name.
                if (passage.guess && carries(line, passage.guess.name)) {
                    continue;
                }

                line.speaker = passageMarker(unclearLabel, passage.shownSpeaker ?? passage.speaker!, passage);
                if (passage.guess) {
                    line.guess = true;
                    guessed.set(line, passage.guess.name);
                } else {
                    // The window draws the question from these, never from the mark's text.
                    const readings = passage.readings.filter((reading) => !isUnclearMarker(reading, unclearLabel));
                    line.unclear = { label: passage.speaker!, readings };
                }
                counts.unclear += 1;
            }
        }
    }

    for (const [line, name] of refusedLabels) {
        if (!ranged.has(line) && !voiced.has(line) && !speakerMarked.has(line)) {
            line.speaker = `[${unclearLabel}: not ${name}]`;
            line.unclear = { label: sourceLabel.get(line) ?? name, readings: [] };
            counts.unclear += 1;
        }
    }

    for (const line of lines) {
        const renamed = corrections.labels?.[line.speaker];

        if (renamed) {
            line.speaker = renamed;
            counts.labels += 1;
        }
    }

    // Marks go in as placeholders before the fixes and the dictionary, so the document text a quote carries stays as
    // written; the placeholders are filled in at the end.
    const marked: string[] = [];
    const markedBy: Array<string | undefined> = [];
    const markedLines = new Map<TranscriptEntry, number[]>();

    for (const mark of corrections.marks ?? []) {
        const found = heardLineAt(source, mark, mark.heard);
        const line = found.kind === "found" ? all[found.index] : undefined;
        const hit = line ? heardIn(line.text, mark.heard)[0] : undefined;

        if (!line || !hit) {
            if (mark.item) {
                const earlier = line
                    ? markedLines
                          .get(line)
                          ?.map((index) => markedBy[index])
                          .find(Boolean)
                    : undefined;
                outcomes.push(
                    found.kind === "ambiguous"
                        ? ambiguous(mark.item, found, ` with "${mark.heard}"`, mark.atSec)
                        : earlier
                          ? {
                                item: mark.item,
                                status: "shadowed",
                                by: earlier,
                                reason: `${earlier} marked those words`,
                            }
                          : { item: mark.item, status: "not-found", reason: `no "${mark.heard}" at ${at(mark.atSec)}` }
                );
            }

            continue;
        }

        const placeholder = `\uE000${marked.length}\uE000`;
        markedLines.set(line, [...(markedLines.get(line) ?? []), marked.length]);
        markedBy.push(mark.item);
        marked.push(writtenMark(mark, corrections.notes ?? "inline"));
        line.text = `${line.text.slice(0, hit.at)}${placeholder}${line.text.slice(hit.at + hit.text.length)}`;
        counts.marks += 1;

        if (mark.item) {
            outcomes.push({ item: mark.item, status: "applied", lines: addressOf(line) });
        }
    }

    // A term fix covers its words everywhere, or only in its own line. A fix that finds nothing left was covered by an
    // earlier mark or fix of the same words.
    const fixedBy: Array<{ item?: string; heard: string; lines: Set<TranscriptEntry> }> = [];

    for (const fix of corrections.terms ?? []) {
        let targets: TranscriptEntry[] = lines;

        const addresses = fix.lines ?? (fix.atSec !== undefined ? [{ atSec: fix.atSec, line: fix.line }] : undefined);
        if (addresses !== undefined) {
            targets = [];
            let failed = false;
            for (const address of addresses) {
                const found = heardLineAt(source, address, termFixPattern(fix));
                if (found.kind !== "found") {
                    if (fix.item) {
                        outcomes.push(
                            found.kind === "ambiguous"
                                ? ambiguous(fix.item, found, ` with "${fix.heard}"`, address.atSec)
                                : { item: fix.item, status: "not-found", reason: `no line at ${at(address.atSec)}` }
                        );
                    }
                    failed = true;
                    break;
                }
                const line = all[found.index]!;
                if (!targets.includes(line)) {
                    targets.push(line);
                }
            }
            if (failed) {
                continue;
            }
        }

        const re = termFixPattern(fix);
        const changed = new Set<TranscriptEntry>();

        for (const line of targets) {
            line.text = line.text.replace(re, (_match, ending: string | undefined) => {
                changed.add(line);
                counts.terms += 1;
                return termFixReplacement(fix, ending);
            });
        }

        fixedBy.push({ item: fix.item, heard: fix.heard, lines: changed });

        if (!fix.item) {
            continue;
        }

        if (changed.size > 0) {
            outcomes.push({ item: fix.item, status: "applied", lines: [...changed].flatMap(addressOf) });
            continue;
        }

        const where = fix.atSec !== undefined ? ` at ${at(fix.atSec)}` : "";
        const heardOnce = targets.some((line) => {
            const index = indexOf.get(line);
            return index !== undefined && heardIn(entries[index]!.text, fix.heard).length > 0;
        });
        const overlaps = (heard: string) =>
            heardIn(heard, fix.heard).length > 0 || heardIn(fix.heard, heard).length > 0;
        const by = heardOnce
            ? [
                  ...(corrections.marks ?? [])
                      .filter((mark) => mark.item && overlaps(mark.heard))
                      .map((mark) => mark.item),
                  ...fixedBy
                      .filter((earlier) => earlier.item && earlier.lines.size > 0 && overlaps(earlier.heard))
                      .map((earlier) => earlier.item),
              ].find((item) => item && item !== fix.item)
            : undefined;
        outcomes.push(
            by
                ? { item: fix.item, status: "shadowed", by, reason: `${by} changed "${fix.heard}" first` }
                : { item: fix.item, status: "not-found", reason: `no "${fix.heard}"${where}` }
        );
    }

    // The dictionary writes a changed line anew, line for line, so the named lines are followed through it.
    let named = new Set<TranscriptEntry>([...ranged, ...voiced.keys()].filter((line) => !rangeGuess.has(line)));
    let sources = new Map(
        lines.flatMap((line): Array<[TranscriptEntry, number]> => {
            const index = indexOf.get(line);
            return index === undefined ? [] : [[line, index]];
        })
    );

    if (corrections.dictionary) {
        const applied = applyDictionary(lines, corrections.dictionary, { notes: corrections.notes });
        named = new Set(applied.entries.filter((_, index) => named.has(lines[index]!)));
        guessed = new Map(
            applied.entries.flatMap((entry, index): Array<[TranscriptEntry, string]> => {
                const name = guessed.get(lines[index]!);
                return name === undefined ? [] : [[entry, name]];
            })
        );
        sources = new Map(
            applied.entries.flatMap((entry, index): Array<[TranscriptEntry, number]> => {
                const source = sources.get(lines[index]!);
                return source === undefined ? [] : [[entry, source]];
            })
        );
        lines = applied.entries;
        counts.fixes = applied.fixes;
        counts.spoken = applied.spoken;
        counts.fuzzy = applied.fuzzy;
        counts.expansions = applied.expansions;
        counts.meanings = applied.meanings;
    }

    // Open words last, so they are found as the reader sees the corrected line. Each marker goes in as a placeholder
    // too, so a later passage for the same words cannot mark the words inside it a second time.
    const unclearMarked: string[] = [];

    for (const passage of corrections.unclear?.passages ?? []) {
        const heard = passage.heard;

        if (!heard) {
            continue;
        }

        const word = heardPattern(heard, "iu");

        for (const line of lines) {
            if (inRange(line, passage) && word.test(line.text)) {
                const placeholder = `\uE001${unclearMarked.length}\uE001`;
                unclearMarked.push(passageMarker(unclearLabel, heard, passage));
                line.text = line.text.replace(word, placeholder);
                counts.unclear += 1;
            }
        }
    }

    if (marked.length > 0 || unclearMarked.length > 0) {
        for (const line of lines) {
            line.text = line.text
                .replace(/\uE001(\d+)\uE001/g, (_, index: string) => unclearMarked[Number(index)] ?? "")
                .replace(/\uE000(\d+)\uE000/g, (_, index: string) => marked[Number(index)] ?? "");
        }
    }

    return { entries: lines, named, guessed, sources, outcomes, ...counts };
}

/** The source line a removal names: its address when that line still holds the heard text, else the one in its range. */
function removalLine(
    source: TranscriptLines,
    removal: { fromSec: number; toSec: number; heard: string; line?: number }
): LineLookup {
    const holds = (entry: TranscriptEntry | undefined): boolean =>
        entry !== undefined && entry.text === removal.heard && inRange(entry, removal);

    if (removal.line !== undefined && holds(source.entries[removal.line])) {
        return { kind: "found", index: removal.line };
    }

    const indexes = source.entries.flatMap((entry, index) => (holds(entry) ? [index] : []));

    if (indexes.length === 0) {
        return { kind: "none" };
    }

    return indexes.length === 1 ? { kind: "found", index: indexes[0]! } : { kind: "ambiguous", indexes };
}
