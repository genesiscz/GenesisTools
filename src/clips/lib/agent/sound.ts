import { openProject } from "@app/recorder/lib/edit";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { gainFor, whyKept } from "../export-loudness";
import { factsOf, readFacts } from "../facts";
import { movieLoudness, soundLevels } from "../loudness";
import { exportLoudness } from "../settings";
import { type AskedRange, clipSecondAt, piecesOf, playedRange, playsAt } from "./clock";
import { inProof } from "./frames";
import type { LookInput } from "./looks";
import { proofOf } from "./proof";
import { spokenLines } from "./spoken";

const WINDOW_SEC = 0.25;
const BARS = "▁▂▃▄▅▆▇█";
const FLOOR_DB = -50;
const QUIET_DB = -42;
const MIN_QUIET_SEC = 1.5;

const round = (value: number) => Math.round(value * 100) / 100;

/** Under loud music everything is within a few decibels; a smaller scale than this would make noise look like a scream. */
const LEAST_SCALE_DB = 12;

/** Bars from the quietest to the loudest of `all`, so that a loud moment stands out also where music plays all along. */
export function barsOf(levels: readonly number[], all: readonly number[] = levels): string {
    return barsAgainst(all)(levels);
}

/** The same bars for many rows of one track: its scale is worked out once. */
export function barsAgainst(all: readonly number[]): (levels: readonly number[]) => string {
    const sorted = [...all].sort((a, b) => a - b);
    const at = (share: number) => sorted[Math.round(share * (sorted.length - 1))] ?? 0;
    const top = at(0.99);
    const low = Math.min(top - LEAST_SCALE_DB, Math.max(FLOOR_DB, at(0.05) - 2));
    const step = (top - low) / BARS.length;
    return (levels) =>
        levels.map((db) => BARS[Math.max(0, Math.min(BARS.length - 1, Math.floor((db - low) / step)))]).join("");
}

/** The words that begin from one second up to another, in the order they came in, without a look at all of them. */
export function saidBetween(words: ReadonlyArray<{ fromSec: number; text: string }>) {
    const byStart = words.map((word, at) => ({ ...word, at })).sort((a, b) => a.fromSec - b.fromSec);

    return (from: number, to: number): string[] => {
        let low = 0;
        let high = byStart.length;

        while (low < high) {
            const middle = (low + high) >> 1;

            if (byStart[middle].fromSec < from) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        let end = low;

        while (end < byStart.length && byStart[end].fromSec < to) {
            end++;
        }

        return byStart
            .slice(low, end)
            .sort((a, b) => a.at - b.at)
            .map(({ text }) => text);
    };
}

/** So far apart two loud seconds stand. */
const APART_SEC = 2;

/** The three loudest seconds that have no louder one right beside them. */
export function loudestSeconds(samples: ReadonlyArray<{ db: number; sec: number }>): number[] {
    const found: number[] = [];
    /** Every louder second that was looked at, by its stretch of the movie, so only the near ones are compared. */
    const louder = new Map<number, number[]>();

    for (const { sec } of [...samples].sort((a, b) => b.db - a.db)) {
        const stretch = Math.floor(sec / APART_SEC);
        const isNear = [stretch - 1, stretch, stretch + 1].some((index) =>
            louder.get(index)?.some((other) => Math.abs(other - sec) < APART_SEC)
        );

        if (!isNear) {
            found.push(sec);
        }

        if (found.length === 3) {
            break;
        }

        const here = louder.get(stretch) ?? [];
        here.push(sec);
        louder.set(stretch, here);
    }

    return found;
}

export interface QuietPart {
    from: number;
    to: number;
}

/** Stretches of the result where nearly nothing is heard, in its own seconds. */
export function quietParts(levels: readonly number[], windowSec: number): QuietPart[] {
    const parts: QuietPart[] = [];

    for (const [index, db] of levels.entries()) {
        const from = index * windowSec;
        const last = parts.at(-1);

        if (db > QUIET_DB) {
            continue;
        }

        if (last && from - last.to < windowSec / 2) {
            last.to = from + windowSec;
        } else {
            parts.push({ from, to: from + windowSec });
        }
    }

    return parts.filter((part) => part.to - part.from >= MIN_QUIET_SEC);
}

/**
 * The seconds of the clip that play between two seconds of the result, in the order in which they play. A cut or a replay
 * between them makes two stretches: the two ends alone would name words that nobody hears, or none at all.
 */
export function clipStretches(project: EditProject, fromSec: number, toSec: number): QuietPart[] {
    const found: QuietPart[] = [];

    for (const { piece, fromSec: start, toSec: end } of piecesOf(project)) {
        const [a, b] = [Math.max(fromSec, start), Math.min(toSec, end)];

        if (b <= a) {
            continue;
        }

        const at = (sec: number) => round(piece.fromUs / 1e6 + (sec - start) * piece.speed);
        const [from, to] = [at(a), at(b)];
        const last = found.at(-1);

        if (last && Math.abs(from - last.to) <= 0.01) {
            last.to = to;
        } else {
            found.push({ from, to });
        }
    }

    return found;
}

export interface SoundReport {
    from: number;
    to: number;
    /** Every quarter of a second one bar, a new row every five seconds, with the words of these seconds. */
    rows: string[];
    /** exported: how loud the exported file will be. */
    loudness: { lufs: number; peakDb: number; exported: number } | null;
    loudest: number[];
    quiet: QuietPart[];
    heard: string[];
    renderSec: number;
}

const ROW_SEC = 5;

/** The sound of the result as text: levels, words, laughs and silences, by the seconds of the clip. */
export async function soundOf(input: LookInput & AskedRange): Promise<SoundReport> {
    const { clip, signal } = input;
    const edit = input.project ?? (await openProject(clip.movie)).project;
    const range = playedRange(edit, input);
    const proof = await proofOf({ clip, project: edit, part: range, signal });
    const all = await soundLevels({ path: proof.movie, windowSec: WINDOW_SEC, signal });
    const first = Math.round(inProof(proof.part, range.fromSec) / WINDOW_SEC);
    const levels = all.slice(first, first + Math.round((range.toSec - range.fromSec) / WINDOW_SEC));
    const at = (index: number) => clipSecondAt(edit, range.fromSec + index * WINDOW_SEC);
    const lines = spokenLines(clip.movie, edit) ?? [];
    const perRow = ROW_SEC / WINDOW_SEC;
    const wordsIn = saidBetween(lines.flatMap((line) => line.words));
    const bars = barsAgainst(levels);
    const rows = Array.from({ length: Math.ceil(levels.length / perRow) }, (_, row) => {
        const part = levels.slice(row * perRow, (row + 1) * perRow);
        const from = at(row * perRow);
        const end = Math.min(range.toSec - 0.001, range.fromSec + (row + 1) * ROW_SEC);
        const words = clipStretches(edit, range.fromSec + row * ROW_SEC, end).flatMap((heard) =>
            wordsIn(heard.from, heard.to)
        );
        return `${String(from).padStart(6)} s  ${bars(part).padEnd(perRow)}  ${words.join(" ")}`.trimEnd();
    });
    const heardAs = await movieLoudness(proof.movie, signal);
    const evens = whyKept(clip, await exportLoudness()) === null;
    const loudest = loudestSeconds(levels.map((db, index) => ({ db, sec: at(index) })));
    const facts = readFacts(clip.movie);
    const heard = (facts ? factsOf(facts, "sound") : [])
        .filter((fact) => fact.label !== "silence" && fact.score >= 0.5)
        .filter((fact) => {
            const plays = playsAt(edit, fact.fromSec);
            return plays !== null && plays >= range.fromSec && plays < range.toSec;
        })
        .map((fact) => `${fact.label} ${round(fact.fromSec)} to ${round(fact.toSec)} s`);
    return {
        from: at(0),
        to: clipSecondAt(edit, range.toSec - 0.001),
        rows,
        loudness: heardAs
            ? { ...heardAs, exported: evens ? round(heardAs.lufs + gainFor(heardAs.lufs)) : heardAs.lufs }
            : null,
        loudest,
        quiet: quietParts(levels, WINDOW_SEC).flatMap((part) =>
            clipStretches(edit, range.fromSec + part.from, Math.min(range.toSec - 0.001, range.fromSec + part.to))
        ),
        heard,
        renderSec: proof.renderSec,
    };
}
