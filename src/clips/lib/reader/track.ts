import { parseJson3Events } from "../captions";

/** What the captions say beside the words. A site writes them in brackets, in the language of the video. */
export const MARK_KINDS = ["laugh", "scream", "cheer", "music", "breath"] as const;
export type MarkKind = (typeof MARK_KINDS)[number];

const MARKS: ReadonlyArray<{ kind: MarkKind; pattern: RegExp }> = [
    { kind: "laugh", pattern: /smích|smiech|chechot|chichot|frkn|laugh|giggl|chuckl|snort/iu },
    { kind: "scream", pattern: /křik|krik|výkřik|ječení|scream|shout|yell/iu },
    { kind: "cheer", pattern: /potlesk|jásání|jasot|applause|cheer/iu },
    { kind: "music", pattern: /hudba|zpěv|spev|music|singing/iu },
    { kind: "breath", pattern: /vzdech|povzdech|sténání|sigh|groan|gasp/iu },
];

export interface Mark {
    atSec: number;
    kind: MarkKind;
}

export interface TrackWord {
    fromSec: number;
    toSec: number;
    text: string;
}

/** One line of a recording's words, on the clock of the recording. */
export interface TrackLine {
    fromSec: number;
    toSec: number;
    /** What is said, without marks. */
    text: string;
    /** So many times another person begins to speak in it. */
    turns: number;
    /** The first words of the line belong to another person than the line before. */
    startsTurn: boolean;
    /** Swear words that the site did not write out. */
    hidden: number;
    marks: Mark[];
    /** Null when the words have no times of their own. */
    words: TrackWord[] | null;
}

/** Longer without a word is a hole: an upload that does not show this part, or captions that stop. */
const HOLE_SEC = 180;

/** How much of a recording the words cover, 0..1. A streamer who is quiet for some seconds is no hole. */
export function shareOfWords(lines: readonly TrackLine[], durationSec: number): number {
    const spoken = lines.filter(({ text }) => text !== "").sort((a, b) => a.fromSec - b.fromSec);
    let [end, holes] = [0, 0];

    for (const { fromSec, toSec } of [...spoken, { fromSec: durationSec, toSec: durationSec }]) {
        const gap = Math.min(fromSec, durationSec) - end;
        holes += gap > HOLE_SEC ? gap : 0;
        end = Math.max(end, toSec);
    }

    return durationSec > 0 && spoken.length > 0 ? Math.max(0, 1 - holes / durationSec) : 0;
}

const BRACKETS = /\[([^\]]*)\]/gu;
const HIDDEN = /^[\s_]+$/u;
const TURN = /(?:>>|&gt;&gt;)/gu;

const plain = (text: string) => text.replace(TURN, " ").replace(BRACKETS, " ").replace(/\s+/gu, " ").trim();

/** Sums of milliseconds leave tails such as 5722.638999999999. */
export const inMs = (sec: number) => Math.round(sec * 1000) / 1000;

export const markOf = (tag: string): MarkKind | null => MARKS.find(({ pattern }) => pattern.test(tag))?.kind ?? null;

/** YouTube's `json3` captions with what they mark: laughs, screams, new speakers, hidden swear words. */
export function parseTrack(content: string): TrackLine[] {
    const lines: TrackLine[] = [];

    for (const { tStartMs, dDurationMs, segs, aAppend } of parseJson3Events(content)) {
        const raw = (segs ?? []).filter((seg) => seg.utf8.trim().length > 0);

        if (aAppend || raw.length === 0) {
            continue;
        }

        const fromSec = tStartMs / 1000;
        const toSec = inMs((tStartMs + dDurationMs) / 1000);
        const timed = raw.length > 1 && raw.slice(1).every((seg) => seg.tOffsetMs !== undefined);
        const at = (index: number) =>
            index < raw.length ? inMs(fromSec + (timed ? (raw[index].tOffsetMs ?? 0) / 1000 : 0)) : toSec;
        const whole = raw.map((seg) => seg.utf8).join(" ");
        const tags = raw.flatMap((seg, index) =>
            [...seg.utf8.matchAll(BRACKETS)].map(([, tag]) => ({ atSec: at(index), tag }))
        );
        lines.push({
            fromSec,
            toSec,
            text: plain(raw.map((seg) => seg.utf8.trim()).join(" ")),
            turns: whole.match(TURN)?.length ?? 0,
            startsTurn: /^\s*(?:>>|&gt;&gt;)/u.test(whole),
            hidden: tags.filter(({ tag }) => HIDDEN.test(tag)).length,
            marks: tags.flatMap(({ atSec, tag }) => {
                const kind = markOf(tag);
                return kind ? [{ atSec, kind }] : [];
            }),
            words: timed
                ? raw.flatMap((seg, index) => {
                      const text = plain(seg.utf8);
                      return text ? [{ fromSec: at(index), toSec: at(index + 1), text }] : [];
                  })
                : null,
        });
    }

    return withoutOverlap(lines);
}

/** An automatic line stays on the screen while the next one is spoken; the next line's start ends it. */
export function withoutOverlap(lines: TrackLine[]): TrackLine[] {
    return lines.map((line, index) => {
        const next = lines[index + 1]?.fromSec ?? Number.POSITIVE_INFINITY;
        const toSec = Math.max(line.fromSec, Math.min(line.toSec, next));
        return {
            ...line,
            toSec,
            words:
                line.words?.map((word) => ({ ...word, toSec: Math.max(word.fromSec, Math.min(word.toSec, toSec)) })) ??
                null,
        };
    });
}

/** The words with their times; a line whose words have none is one long word. */
export const wordsOfTrack = (lines: readonly TrackLine[]): TrackWord[] =>
    lines.flatMap(
        (line) => line.words ?? (line.text ? [{ fromSec: line.fromSec, toSec: line.toSec, text: line.text }] : [])
    );
