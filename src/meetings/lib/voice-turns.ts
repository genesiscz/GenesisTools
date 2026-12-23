import { speakerVoices } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { GroupBand } from "./engine/identity/GroupNaming";
import type { HeardTurn } from "./engine/input/RecordingObservations";

/** The name a voice group has in this meeting, as the group naming gave it. */
export interface TurnName {
    readonly person: string;
    readonly confidence: number;
    readonly band: GroupBand;
}

export interface VoiceTurnRule {
    /** A turn shorter than this is noise of the grouping (a breath, the edge of the other voice), not a segment. */
    readonly minTurnSec: number;
    /** A piece of the line with fewer words is no segment: it joins the piece before it. */
    readonly minWords: number;
    /** A cut placed by the share of the line's speech time, not by word times, keeps this part of its confidence. */
    readonly sharePlacement: number;
    /**
     * In a transcript that marks its sentences, a cut moves to the nearest sentence start at most this many words
     * away. A cut with none leaves the line without a guess: the voices change inside a sentence only when the grouping
     * is wrong.
     */
    readonly sentenceWords: number;
}

export const voiceTurnRule: VoiceTurnRule = Object.freeze({
    minTurnSec: 0.6,
    minWords: 2,
    sharePlacement: 0.8,
    sentenceWords: 4,
});

/** A word that ends a sentence: a full stop, a question or an exclamation mark, or an ellipsis, maybe before a quote. */
const SENTENCE_END = /[.?!…]["'”»)\]]*$/;

/** Every voice of `name` (one person, or several joined with `VOICE_JOIN`) is one of `voices`. */
export function hearsEvery(voices: readonly string[], name: string): boolean {
    return speakerVoices(name).every((one) => voices.some((voice) => sameName(voice, one)));
}

/** Whether a transcript marks where its sentences end: at least half of its lines hold a sentence end. */
export function marksSentences(texts: readonly string[]): boolean {
    const marked = texts.filter((text) => text.split(/\s+/).some((word) => SENTENCE_END.test(word))).length;
    return texts.length > 0 && marked * 2 >= texts.length;
}

/** One voice of a line: from its first word to the next segment, with the name's confidence. */
export interface TurnSegment {
    fromWord: number;
    person: string;
    score: number;
}

export type CutPlacement = "words" | "share" | "channels";

/** A line cut at its voice turns: each piece named by the group that speaks it, as a guess. */
export interface SegmentedLine {
    segments: TurnSegment[];
    /**
     * `words`: the cuts follow the line's word times; `share`: the cuts sit at the share of the line's speech time;
     * `channels`: the recorder wrote each side of the cut down on its own channel (`channelCut`).
     */
    placement: CutPlacement;
    /** The lowest segment confidence: the line's guess is as sure as its least sure voice. */
    score: number;
    band: GroupBand;
}

/** Why a line heard as several voices gets no cut: a kept turn's group has no name, or names a person the line cannot
 * have, or one person speaks every kept turn, or a voice comes back after another, or the pieces of the other voices
 * are too short, or a cut falls inside a sentence of a transcript that marks its sentences. */
export type TurnRefusal =
    | "unnamed-group"
    | "not-eligible"
    | "one-voice"
    | "voice-returns"
    | "too-few-words"
    | "no-sentence-end";

interface Run {
    fromSec: number;
    fromWord?: number;
    person: string;
    score: number;
    band: GroupBand;
}

/**
 * The guess for a line the grouping heard as several voices. Every turn of `minTurnSec` or more must have a name, the
 * turns of one person in a row are one segment, a person who speaks again after another leaves the line uncut, each
 * segment starts at the word where its turn starts (the turn's own `fromWord` when it has one, else by word times when every word has one, else by the share of the
 * speech time over the words' letters), a cut with no word of its own moves to the nearest sentence start in a
 * transcript that marks its sentences, and a piece of fewer than `minWords` words joins the piece before it. A line that cannot be cut so says why
 * (`TurnRefusal`).
 */
export function segmentLine(input: {
    turns: readonly HeardTurn[];
    /** The name of each voice group, by `HeardTurn.group`. */
    names: ReadonlyMap<string, TurnName>;
    text: string;
    words?: TranscriptEntry["words"];
    /** Who may speak the line; a turn named for anyone else leaves the line without a guess. */
    eligible?: readonly string[];
    /** The transcript marks its sentences (`marksSentences`): every cut must sit at a sentence start. */
    punctuated?: boolean;
    rule?: VoiceTurnRule;
}): SegmentedLine | { refused: TurnRefusal } {
    const rule = input.rule ?? voiceTurnRule;
    const kept = input.turns.filter((turn) => turn.toSec - turn.fromSec >= rule.minTurnSec);
    const runs: Run[] = [];
    for (const turn of kept) {
        const name = input.names.get(turn.group);
        if (!name) {
            return { refused: "unnamed-group" };
        }

        if (input.eligible && !input.eligible.some((person) => sameName(person, name.person))) {
            return { refused: "not-eligible" };
        }

        const last = runs.at(-1);
        if (last && sameName(last.person, name.person)) {
            last.score = Math.min(last.score, name.confidence);
            last.band = last.band === "sure" && name.band === "sure" ? "sure" : "check";
            continue;
        }

        runs.push({
            fromSec: turn.fromSec,
            fromWord: turn.fromWord,
            person: name.person,
            score: name.confidence,
            band: name.band,
        });
    }
    if (distinctPeople(runs) < 2) {
        return { refused: "one-voice" };
    }

    // One person, a moment of another, the first again: the grouping heard a second voice inside one person's speech.
    if (distinctPeople(runs) < runs.length) {
        return { refused: "voice-returns" };
    }

    const spans = [...input.text.matchAll(/\S+/g)].map((match) => ({
        word: match[0],
        from: match.index,
        to: match.index + match[0].length,
    }));
    const timed = spans.map((span) =>
        input.words?.find(
            (word) => word.range.location <= span.from && word.range.location + word.range.length >= span.to
        )
    );
    // The first segment starts at word 0 whatever its turn says, so only the later ones need a place.
    const placed = runs.slice(1).every((run) => run.fromWord !== undefined);
    const placement = placed ? "channels" : spans.length > 0 && timed.every(Boolean) ? "words" : "share";
    const startOf =
        placement === "words"
            ? (sec: number) => timed.findIndex((word) => (word!.startSec + word!.endSec) / 2 >= sec)
            : shareStart(input.turns, spans);

    let segments: TurnSegment[] = [];
    for (const [index, run] of runs.entries()) {
        const found = index === 0 ? 0 : (run.fromWord ?? startOf(run.fromSec));
        const heard = found < 0 ? spans.length : found;
        // A later turn that starts at or before the previous cut, or after the last word, has no words of its own.
        const ownWords = (at: number) => at < spans.length && (segments.length === 0 || at > segments.at(-1)!.fromWord);
        if (!ownWords(heard)) {
            continue;
        }

        const fromWord =
            index > 0 && input.punctuated && run.fromWord === undefined
                ? sentenceStart(spans, heard, rule.sentenceWords)
                : heard;
        if (fromWord < 0) {
            return { refused: "no-sentence-end" };
        }

        if (!ownWords(fromWord)) {
            continue;
        }

        segments.push({
            fromWord,
            person: run.person,
            score: run.score * (placement === "share" ? rule.sharePlacement : 1),
        });
    }
    segments = joinShortPieces(segments, spans.length, rule.minWords);
    if (distinctPeople(segments) < 2) {
        return { refused: "too-few-words" };
    }

    const bands = new Set(
        runs.filter((run) => segments.some((one) => sameName(one.person, run.person))).map((run) => run.band)
    );
    return {
        segments,
        placement,
        score: Math.min(...segments.map((segment) => segment.score)),
        band: placement !== "share" && !bands.has("check") ? "sure" : "check",
    };
}

/** The sentence start nearest to a cut, at most `reach` words away (the earlier one on a tie), or -1 with none. */
function sentenceStart(spans: ReadonlyArray<{ word: string }>, cut: number, reach: number): number {
    for (let distance = 0; distance <= reach; distance++) {
        for (const at of [cut - distance, cut + distance]) {
            if (at >= 1 && at < spans.length && SENTENCE_END.test(spans[at - 1]!.word)) {
                return at;
            }
        }
    }

    return -1;
}

function distinctPeople(rows: ReadonlyArray<{ person: string }>): number {
    return rows.filter((row, index) => rows.findIndex((other) => sameName(other.person, row.person)) === index).length;
}

/**
 * Where a turn that starts at a second begins among the words, when the words have no times: the line's speech runs
 * from its first turn's start to its last turn's end, and each word takes a share of it by its letters.
 */
function shareStart(turns: readonly HeardTurn[], spans: ReadonlyArray<{ from: number; to: number }>) {
    const fromSec = Math.min(...turns.map((turn) => turn.fromSec));
    const toSec = Math.max(...turns.map((turn) => turn.toSec));
    const letters = spans.reduce((sum, span) => sum + span.to - span.from, 0);
    const middles: number[] = [];
    let before = 0;
    for (const span of spans) {
        const length = span.to - span.from;
        middles.push((before + length / 2) / letters);
        before += length;
    }

    return (sec: number) => {
        const share = toSec > fromSec ? (sec - fromSec) / (toSec - fromSec) : 0;
        return middles.findIndex((middle) => middle >= share);
    };
}

/** A piece of fewer than `minWords` words joins the piece before it (the first joins the next), then a person's pieces in a row join. */
function joinShortPieces(segments: TurnSegment[], words: number, minWords: number): TurnSegment[] {
    let rows = segments;
    for (;;) {
        const short = rows.findIndex((row, index) => (rows[index + 1]?.fromWord ?? words) - row.fromWord < minWords);
        if (short < 0 || rows.length < 2) {
            break;
        }

        rows =
            short === 0
                ? [{ ...rows[1]!, fromWord: 0 }, ...rows.slice(2)]
                : [...rows.slice(0, short), ...rows.slice(short + 1)];
    }

    const joined: TurnSegment[] = [];
    for (const row of rows) {
        const last = joined.at(-1);
        if (last && sameName(last.person, row.person)) {
            last.score = Math.min(last.score, row.score);
            continue;
        }

        joined.push({ ...row });
    }

    return joined;
}
