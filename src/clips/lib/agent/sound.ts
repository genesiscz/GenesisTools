import { openProject } from "@app/recorder/lib/edit";
import { gainFor, whyKept } from "../export-loudness";
import { factsOf, readFacts } from "../facts";
import { movieLoudness, soundLevels } from "../loudness";
import { exportLoudness } from "../settings";
import { type AskedRange, clipSecondAt, playedRange, playsAt } from "./clock";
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
    const sorted = [...all].sort((a, b) => a - b);
    const at = (share: number) => sorted[Math.round(share * (sorted.length - 1))] ?? 0;
    const top = at(0.99);
    const low = Math.min(top - LEAST_SCALE_DB, Math.max(FLOOR_DB, at(0.05) - 2));
    const step = (top - low) / BARS.length;
    return levels.map((db) => BARS[Math.max(0, Math.min(BARS.length - 1, Math.floor((db - low) / step)))]).join("");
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
    const words = lines.flatMap((line) => line.words);
    const rows = Array.from({ length: Math.ceil(levels.length / perRow) }, (_, row) => {
        const part = levels.slice(row * perRow, (row + 1) * perRow);
        const from = at(row * perRow);
        const to = clipSecondAt(edit, Math.min(range.toSec - 0.001, range.fromSec + (row + 1) * ROW_SEC));
        const said = words.filter((word) => word.fromSec >= from && word.fromSec < to).map((word) => word.text);
        return `${String(from).padStart(6)} s  ${barsOf(part, levels).padEnd(perRow)}  ${said.join(" ")}`.trimEnd();
    });
    const heardAs = await movieLoudness(proof.movie, signal);
    const evens = whyKept(clip, await exportLoudness()) === null;
    const loudest = levels
        .map((db, index) => ({ db, sec: at(index) }))
        .sort((a, b) => b.db - a.db)
        .filter(({ sec }, index, sorted) => !sorted.slice(0, index).some((other) => Math.abs(other.sec - sec) < 2))
        .slice(0, 3)
        .map(({ sec }) => sec);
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
        quiet: quietParts(levels, WINDOW_SEC).map((part) => ({
            from: at(Math.round(part.from / WINDOW_SEC)),
            to: clipSecondAt(edit, Math.min(range.toSec - 0.001, range.fromSec + part.to)),
        })),
        heard,
        renderSec: proof.renderSec,
    };
}
