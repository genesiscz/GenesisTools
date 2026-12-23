/**
 * Is there a rule that finds the transcript lines on which several people speak? Lines that a person judged by ear are
 * the answer key, and the features come from what a finished run already saved. No model runs here. Run it on a copy of
 * the store with GENESIS_TOOLS_HOME, because opening a meeting can refresh its source copy.
 *
 *   GENESIS_TOOLS_HOME=<copy> nice -n 5 bun scripts/benchmarks/meetings/several-voices.ts \
 *     --hearings <finish run>/hearings --engine <finish run> --window <window rows.json> \
 *     --ledger <ledger.json> --answers <listening answers.json> [--answers ...] [--draws 5]
 *     [--out <features.json> [--rows-only]]
 *
 * `--hearings` and `--engine` are what `diar/finish.ts run` writes, `--window` holds the rows that the window shows
 * (`{ rows: [{ meeting, line, from, to, words, label }] }`), and `--ledger` is `diar/ledger.ts`'s. A line that two
 * answers judge differently about "several" is left out, for each kind of clip on its own. The output holds numbers and line addresses, never text.
 *
 * What a person could hear decides what "one person" means. A page that played both sides of the call says so in its
 * answers (`side: "unknown"`); the older pages played one side, so nobody could hear there that the other side spoke
 * too. The two kinds are read apart, and only the first one can judge a rule about both sides.
 *
 * Each rule is chosen on half of the meetings and read on the other half, for several draws of the halves. The totals
 * add the test halves of all draws, so a line counts once for each draw that tests it. The line for building on a rule:
 * 40 % of the lines found and 70 % of the findings right, on meetings it was not chosen on.
 *
 * The answer on 2026-12-22 was "no", on 365 lines of 23 meetings, 53 of them with several people. Over 200 draws the
 * best free search reaches 35 % found and 48 % right. The nearest rule (`CANDIDATE`) was made by hand after a look at the
 * same lines: with its numbers chosen on one half it finds 38 % and is right in 66 %. It needs lines it never saw.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { parsePositiveInt } from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { median } from "@genesiscz/utils/math";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { removeDiacritics } from "@genesiscz/utils/string";
import { formatTable } from "@genesiscz/utils/table";
import type { EvidenceSegment, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { MicEnergy } from "../../../src/meetings/lib/energy";
import { OpenedMeeting } from "../../../src/meetings/lib/opened-meeting";

const { values: args } = parseArgs({
    args: import.meta.main ? process.argv.slice(2) : [],
    options: {
        hearings: { type: "string" },
        engine: { type: "string" },
        window: { type: "string" },
        ledger: { type: "string" },
        answers: { type: "string", multiple: true, default: [] },
        out: { type: "string" },
        draws: { type: "string", default: "5" },
        "rows-only": { type: "boolean", default: false },
    },
});

/** A run of one voice shorter than this is a breath or the end of a word. */
const RUN_SEC = 0.3;
/** Line times are whole seconds, so this much at each end can belong to the neighbour. */
const EDGE_SEC = 1;
const STEP_SEC = 0.5;
const MARK_VALID_SEC = 10;
/** A sound that is this much louder than the quiet part of its channel is speech. */
const SPEECH_OVER_FLOOR = 4;

type Piece = [fromSample: number, toSample: number, reason: string, groups: string, masks: string];
interface HeardLine {
    line: number;
    side: "mic" | "call";
    kind: string;
    single?: string;
    window?: string;
    pieces: Piece[];
}
interface WindowRow {
    meeting: string;
    line: number;
    from: number;
    to?: number;
    words: number;
    label: string;
}
interface Judged {
    meeting: string;
    line: number;
    fromSec: number;
    person: string;
    page: string;
    clip: Clip;
}
/** Which sides of the call the person heard. */
type Clip = "both sides" | "one side" | "not known";
interface Answer {
    meeting: string;
    line: number;
    from: number;
    answer: string;
    side?: string;
}
interface Span {
    fromSec: number;
    toSec: number;
}
interface Run extends Span {
    group: string;
}

export interface Row {
    meeting: string;
    line: number;
    page: string;
    clip: Clip;
    side: "mic" | "call";
    several: boolean;
    features: Record<string, number>;
}

const readJson = <T>(path: string): T => SafeJSON.parse(readFileSync(path, "utf8"));

function required(name: "hearings" | "engine" | "window" | "ledger"): string {
    const value = args[name];
    if (!value) {
        throw new Error(`--${name} is missing (see the header of this file)`);
    }

    return value;
}

/** One verdict per line. Later answers of one line replace earlier ones, unless they disagree about "several". */
function judgedLines(): Judged[] {
    const ledger = readJson<{ lines: Array<Judged & { source: string; origin?: string }> }>(required("ledger"));
    const rows: Judged[] = ledger.lines
        .filter((line) => line.source !== "record")
        .map((line) => ({
            ...line,
            page: basename(line.origin ?? "ledger"),
            clip: line.source === "page" ? "one side" : "not known",
        }));

    for (const path of args.answers) {
        const page = readJson<{ answers: Answer[] }>(path);
        rows.push(
            ...page.answers.map(
                (one): Judged => ({
                    meeting: one.meeting,
                    line: one.line,
                    fromSec: one.from,
                    person: one.answer,
                    page: basename(path),
                    clip: one.side === "unknown" ? "both sides" : "one side",
                })
            )
        );
    }

    return rows.filter((row) => row.person !== "cannot-tell" && row.person !== "unclear");
}

/**
 * The verdicts of one line, one for each kind of clip: a clip of one side and a clip of both sides hold different
 * sound, so only answers of the same kind can disagree. A kind whose answers disagree about "several" gives none.
 */
export function verdictsByClip<T extends { clip: Clip; person: string }>(
    given: readonly T[]
): Array<{ several: boolean; last: T }> {
    return [...Map.groupBy(given, (one) => one.clip === "both sides").values()].flatMap((own) => {
        const several = new Set(own.map((one) => one.person === "several"));
        return several.size > 1 ? [] : [{ several: several.has(true), last: own.at(-1)! }];
    });
}

/** Each line once, by its clip of both sides where there is one: the features describe the sound of both. */
export function onePerLine<T extends { meeting: string; line: number; clip: Clip }>(rows: readonly T[]): T[] {
    return [...Map.groupBy(rows, (row) => `${row.meeting}#${row.line}`).values()].map(
        (own) => own.find((row) => row.clip === "both sides") ?? own[0]!
    );
}

/** The voices of a line in order, with short runs dropped and neighbours of one voice joined. */
function runsOf(pieces: Piece[], rate: number): Run[] {
    const runs: Run[] = [];
    for (const [from, to, , groups] of pieces) {
        for (const group of groups ? groups.split("+") : []) {
            const last = runs.findLast((run) => run.group === group);
            const fromSec = from / rate;
            if (last && fromSec - last.toSec < 0.05) {
                last.toSec = to / rate;
            } else {
                runs.push({ group, fromSec, toSec: to / rate });
            }
        }
    }

    return runs.filter((run) => run.toSec - run.fromSec >= RUN_SEC);
}

const seconds = (spans: readonly Span[]) => spans.reduce((sum, span) => sum + span.toSec - span.fromSec, 0);

function secondsByGroup(runs: readonly Run[]): Array<[group: string, seconds: number]> {
    const by = Map.groupBy(runs, (run) => run.group);
    return [...by].map(([group, own]): [string, number] => [group, seconds(own)]).sort((a, b) => b[1] - a[1]);
}

/** Runs cut to the inside of the line, without the first and the last second. */
function inside(runs: readonly Run[], span: Span): Run[] {
    return runs
        .map((run) => ({
            ...run,
            fromSec: Math.max(run.fromSec, span.fromSec + EDGE_SEC),
            toSec: Math.min(run.toSec, span.toSec - EDGE_SEC),
        }))
        .filter((run) => run.toSec - run.fromSec >= RUN_SEC);
}

const wordsOf = (text: string) =>
    removeDiacritics(text)
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 1);

const overlapSec = (a: Span, b: Span) => Math.max(0, Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec));
const spanOf = (segment: EvidenceSegment): Span => ({ fromSec: segment.startSec, toSec: segment.endSec });

/** The seconds of the line in which each side has a live segment, without a segment that repeats the other side. */
function segmentFeatures(segments: readonly EvidenceSegment[], span: Span, text: string) {
    const touching = segments.filter((segment) => overlapSec(spanOf(segment), span) > 0.2);
    const side = (channel: EvidenceSegment["channel"]) => touching.filter((segment) => segment.channel === channel);
    const said = (list: EvidenceSegment[]) => new Set(list.flatMap((segment) => wordsOf(segment.text ?? "")));
    const mic = side("mic");
    const call = side("system");
    const micWords = said(mic);
    const callWords = said(call);
    const line = wordsOf(text);
    const onlyIn = (own: Set<string>, other: Set<string>) =>
        line.filter((word) => own.has(word) && !other.has(word)).length;
    const sum = (list: EvidenceSegment[]) =>
        list.reduce((total, segment) => total + overlapSec(spanOf(segment), span), 0);
    const micOnly = onlyIn(micWords, callWords);
    const callOnly = onlyIn(callWords, micWords);
    const live = Map.groupBy(call, (segment) => segment.liveName ?? "?");
    const liveSeconds = [...live.values()].map(sum).sort((a, b) => b - a);

    return {
        bothSegmentsSec: Math.min(sum(mic), sum(call)),
        bothWords: Math.min(micOnly, callOnly),
        bothWordsShare: line.length ? Math.min(micOnly, callOnly) / line.length : 0,
        secondLiveNameSec: liveSeconds[1] ?? 0,
    };
}

/** What the call window marked as speaking inside the line. */
function markFeatures(marks: readonly SpeakingObservation[], span: Span, selfName: string) {
    const held = new Map<string, number>();
    let known = 0;
    let changes = 0;
    let lastName: string | undefined;
    let both = 0;

    for (const [index, mark] of marks.entries()) {
        const until = Math.min(marks[index + 1]?.tSec ?? Infinity, mark.validUntilSec ?? mark.tSec + MARK_VALID_SEC);
        const sec = overlapSec({ fromSec: mark.tSec, toSec: until }, span);
        if (sec <= 0 || mark.speakingUnknown) {
            continue;
        }

        known += sec;
        both += mark.speaking.length > 1 ? sec : 0;
        for (const name of mark.speaking) {
            held.set(name, (held.get(name) ?? 0) + sec);
        }

        const top = mark.speaking[0];
        if (top && lastName && top !== lastName) {
            changes++;
        }

        lastName = top ?? lastName;
    }

    const ranked = [...held].sort((a, b) => b[1] - a[1]);
    return {
        markKnownShare: known / Math.max(0.1, span.toSec - span.fromSec),
        markNames: ranked.length,
        markSecondSec: ranked[1]?.[1] ?? 0,
        markTwoAtOnceSec: both,
        markChanges: changes,
        markOthersSec: ranked.filter(([name]) => !sameName(name, selfName)).reduce((sum, [, sec]) => sum + sec, 0),
    };
}

/** The seconds in which the microphone leads and in which the call leads, by the saved loudness of both sides. */
function loudFeatures(energy: MicEnergy, span: Span, floor: { mic: number; call: number }) {
    let micSec = 0;
    let callSec = 0;
    let bothSec = 0;
    const run = { mic: 0, call: 0 };
    const longest = { mic: 0, call: 0 };

    for (let at = span.fromSec; at < span.toSec; at += STEP_SEC) {
        const to = Math.min(span.toSec, at + STEP_SEC);
        const sound = energy.share?.acoustic?.(at, to);
        const mic = energy.share?.(at, to) ?? energy.share?.raw?.(at, to);

        if (mic !== undefined) {
            micSec += mic > 0.6 ? to - at : 0;
            callSec += mic < 0.4 ? to - at : 0;
            run.mic = mic > 0.6 ? run.mic + to - at : 0;
            run.call = mic < 0.4 ? run.call + to - at : 0;
            longest.mic = Math.max(longest.mic, run.mic);
            longest.call = Math.max(longest.call, run.call);
        }

        if (sound && sound.cleanMicRms > floor.mic && sound.callRms > floor.call) {
            bothSec += to - at;
        }
    }

    return {
        micSec,
        callSec,
        features: {
            bothLoudSec: Math.min(micSec, callSec),
            bothLoudRunSec: Math.min(longest.mic, longest.call),
            bothAtOnceSec: bothSec,
        },
    };
}

function loudFloor(energy: MicEnergy, endSec: number): { mic: number; call: number } {
    const mic: number[] = [];
    const call: number[] = [];
    for (let at = 0; at < endSec; at += 2) {
        const sound = energy.share?.acoustic?.(at, at + STEP_SEC);
        if (sound) {
            mic.push(sound.cleanMicRms);
            call.push(sound.callRms);
        }
    }

    const floor = (values: number[]) =>
        values.length ? SPEECH_OVER_FLOOR * values.sort((a, b) => a - b)[Math.floor(values.length / 5)]! : Infinity;
    return { mic: floor(mic), call: floor(call) };
}

/** Where a sentence ends inside the line, with the time shared out over the letters. */
function sentenceEnds(text: string, span: Span): number[] {
    const ends: number[] = [];
    for (const found of text.matchAll(/[.?!…]+(?=\s+\S)/g)) {
        ends.push(span.fromSec + ((found.index + 1) / text.length) * (span.toSec - span.fromSec));
    }

    return ends;
}

async function featuresOf(options: {
    id: string;
    judged: Judged[];
    rows: WindowRow[];
    store: MeetingStore;
}): Promise<Row[]> {
    const { id, judged, rows, store } = options;
    const dump = readJson<{ rate: number; lines: HeardLine[] }>(join(required("hearings"), `${id}.json`));
    const heard = new Map(dump.lines.map((line) => [line.line, line]));
    const record = store.read(id);
    if (!record) {
        throw new Error("no record in this store");
    }

    const opened = OpenedMeeting.of(store, record);
    const evidence = await opened.evidence();
    const energy = await opened.energy();
    const { transcript } = await opened.meeting();
    const marks = [...(evidence?.speaking ?? [])].sort((a, b) => a.tSec - b.tSec);
    const selfName = evidence?.selfName ?? "";
    const byLine = new Map(rows.map((row) => [row.line, row]));
    const floor = loudFloor(energy, rows.at(-1)?.from ?? 0);

    // The name that the engine gives each voice: the name of most lines that the voice speaks alone.
    const shown = new Map(
        readJson<{ lines: Array<{ line: number; name: string | null; shown: string | null }> }>(
            join(required("engine"), `${id}.json`)
        ).lines.map((line) => [line.line, (line.shown ?? "").replace(/^\[(.*?)(?:: \d+ %)?\]$/, "$1")])
    );
    const names = new Map<string, string>();
    for (const [group, own] of Map.groupBy(
        dump.lines.filter((line) => line.single),
        (line) => line.single ?? ""
    )) {
        const counts = Map.groupBy(own.map((line) => shown.get(line.line) ?? "").filter(Boolean), (name) => name);
        const top = [...counts].sort((a, b) => b[1].length - a[1].length)[0];
        if (top) {
            names.set(group, top[0]);
        }
    }

    const totals = new Map<string, number>();
    for (const line of dump.lines) {
        for (const [group, sec] of secondsByGroup(runsOf(line.pieces, dump.rate))) {
            totals.set(group, (totals.get(group) ?? 0) + sec);
        }
    }

    const verdicts = new Map<number, Judged[]>();
    for (const one of judged) {
        const row = rows
            .filter((candidate) => Math.abs(candidate.from - one.fromSec) <= 1)
            .sort((a, b) => Math.abs(a.line - one.line) - Math.abs(b.line - one.line))[0];
        if (row) {
            verdicts.set(row.line, [...(verdicts.get(row.line) ?? []), one]);
        }
    }

    const mainOf = (line: number) => {
        const own = heard.get(line);
        return own ? secondsByGroup(runsOf(own.pieces, dump.rate))[0]?.[0] : undefined;
    };

    const judgedByClip = [...verdicts].flatMap(([index, given]) =>
        verdictsByClip(given).map((verdict) => ({ index, ...verdict }))
    );

    return judgedByClip.flatMap(({ index, several, last }): Row[] => {
        const row = byLine.get(index)!;
        const line = heard.get(index);
        const span = { fromSec: row.from, toSec: row.to ?? row.from + 4 };
        const length = span.toSec - span.fromSec;
        const text = transcript[index]?.text ?? "";
        const runs = line ? runsOf(line.pieces, dump.rate) : [];
        const voices = secondsByGroup(runs);
        const total = voices.reduce((sum, [, sec]) => sum + sec, 0);
        const main = voices[0]?.[0];
        const second = voices[1];
        const inner = secondsByGroup(inside(runs, span)).filter(([group]) => group !== main);
        const neighbours = new Set([mainOf(index - 1), mainOf(index + 1)]);
        const own = runs.filter((run) => run.group !== main);
        const strange = own.filter((run) => {
            const atEdge = run.fromSec - span.fromSec < EDGE_SEC || span.toSec - run.toSec < EDGE_SEC;
            return !(atEdge && neighbours.has(run.group));
        });
        const ordered = runs.toSorted((a, b) => a.fromSec - b.fromSec);
        const turns = ordered.slice(1).flatMap((run, at) => (run.group === ordered[at]!.group ? [] : [run.fromSec]));
        const pauses = ordered.slice(1).map((run, at) => run.fromSec - ordered[at]!.toSec);
        const turnPauses = pauses.filter((_, at) => ordered[at + 1]!.group !== ordered[at]!.group);
        const ends = sentenceEnds(text, span);
        const nearEnd = turns.filter((at) => ends.some((end) => Math.abs(end - at) <= 1)).length;
        const sum = (reason: string) =>
            (line?.pieces ?? [])
                .filter((piece) => piece[2] === reason)
                .reduce((all, [from, to]) => all + (to - from) / dump.rate, 0);
        const mainName = main ? names.get(main) : undefined;
        const secondName = second ? names.get(second[0]) : undefined;
        const words = wordsOf(text).length;
        const loud = loudFeatures(energy, span, floor);

        return [
            {
                meeting: id,
                line: index,
                page: last.page,
                clip: last.clip,
                side: line?.side ?? (loud.micSec > loud.callSec ? "mic" : "call"),
                several,
                features: {
                    lengthSec: length,
                    heard: line ? 1 : 0,
                    voices: voices.length,
                    secondSec: second?.[1] ?? 0,
                    secondShare: total ? (second?.[1] ?? 0) / total : 0,
                    secondInsideSec: inner.reduce((all, [, sec]) => all + sec, 0),
                    secondNotNeighbourSec: seconds(strange),
                    secondOtherNameSec: second && mainName && secondName !== mainName ? second[1] : 0,
                    secondTotalMin: second ? Math.min(second[1], (totals.get(second[0]) ?? 0) / 60) : 0,
                    overlapSec: sum("overlap"),
                    uncertainShare: sum("uncertain") / Math.max(0.1, length),
                    turns: turns.length,
                    longestPauseSec: Math.max(0, ...pauses),
                    turnPauseSec: Math.max(0, ...turnPauses),
                    turnsAtSentence: nearEnd,
                    sentences: ends.length + 1,
                    questionInside: /[?](?=\s+\S)/.test(text) ? 1 : 0,
                    words,
                    wordsPerSec: words / Math.max(0.5, length),
                    sourceNamesOther:
                        mainName && !/^Speaker \d/.test(row.label) && !sameName(row.label, mainName) ? 1 : 0,
                    ...segmentFeatures(evidence?.segments ?? [], span, text),
                    ...markFeatures(marks, span, selfName),
                    ...loud.features,
                },
            },
        ];
    });
}

/* ---------------------------------------------------------------- the rules */

interface Test {
    feature: string;
    atLeast: number;
}
type Joined = "and" | "or";
interface Rule {
    tests: Test[];
    joined: Joined;
}
interface Score {
    found: number;
    right: number;
    all: number;
}

const passes = (row: Row, test: Test) => row.features[test.feature]! >= test.atLeast;
const holds = (row: Row, rule: Rule | undefined) =>
    rule !== undefined &&
    (rule.joined === "and"
        ? rule.tests.every((test) => passes(row, test))
        : rule.tests.some((test) => passes(row, test)));

function scoreOf(rows: readonly Row[], rule: Rule | undefined): Score {
    const found = rows.filter((row) => holds(row, rule));
    return {
        found: found.length,
        right: found.filter((row) => row.several).length,
        all: rows.filter((row) => row.several).length,
    };
}

const add = (a: Score, b: Score): Score => ({
    found: a.found + b.found,
    right: a.right + b.right,
    all: a.all + b.all,
});
const recall = (score: Score) => (score.all ? score.right / score.all : 0);
const precision = (score: Score) => (score.found ? score.right / score.found : 0);
/** How near a rule comes to the line for going on: 1 is on it. The weaker half counts. */
const reach = (score: Score) => Math.min(recall(score) / 0.4, precision(score) / 0.7);
const EMPTY: Score = { found: 0, right: 0, all: 0 };

function levels(rows: readonly Row[], feature: string): number[] {
    const values = [...new Set(rows.map((row) => row.features[feature]!))].filter((value) => value > 0);
    values.sort((a, b) => a - b);
    const step = Math.max(1, Math.floor(values.length / 20));
    return values.filter((_, index) => index % step === 0);
}

/** The best rule with up to `size` tests on these rows, grown one test at a time from the best few. */
function choose(rows: readonly Row[], features: readonly string[], size: number): Rule | undefined {
    const all = features.flatMap((feature) => levels(rows, feature).map((atLeast): Test => ({ feature, atLeast })));
    const ranked = (rules: Rule[]) =>
        rules.map((rule) => ({ rule, value: reach(scoreOf(rows, rule)) })).sort((a, b) => b.value - a.value);
    let best = ranked(all.map((test): Rule => ({ tests: [test], joined: "and" }))).slice(0, 12);
    let top = best[0];

    for (let count = 2; count <= size; count++) {
        const grown = best.flatMap(({ rule }) =>
            all
                .filter((test) => rule.tests.every((one) => one.feature !== test.feature))
                .flatMap((test) =>
                    (rule.tests.length > 1 ? [rule.joined] : (["and", "or"] as const)).map(
                        (joined): Rule => ({ tests: [...rule.tests, test], joined })
                    )
                )
        );
        best = ranked(grown).slice(0, 12);
        if (best[0] && top && best[0].value > top.value) {
            top = best[0];
        }
    }

    return top?.rule;
}

function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Two halves of the meetings with about the same number of lines of several people in each. */
function halves(rows: readonly Row[], seed: number): [Row[], Row[]] {
    const next = random(seed);
    const meetings = [...Map.groupBy(rows, (row) => row.meeting).values()]
        .map((own) => ({ own, key: next(), several: own.filter((row) => row.several).length }))
        .sort((a, b) => a.key - b.key)
        .sort((a, b) => b.several - a.several);
    const sides: [Row[], Row[]] = [[], []];
    for (let index = 0; index < meetings.length; index += 2) {
        const flip = next() < 0.5 ? 0 : 1;
        sides[flip]!.push(...meetings[index]!.own);
        sides[1 - flip]!.push(...(meetings[index + 1]?.own ?? []));
    }

    return sides;
}

const percent = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)} %` : "-");
const cell = (score: Score) =>
    `${percent(score.right, score.all)} (${score.right}/${score.all}) · ${percent(score.right, score.found)} (${score.right}/${score.found})`;
const told = (rule: Rule | undefined) =>
    (rule?.tests ?? [])
        .map((test) => `${test.feature} >= ${Number(test.atLeast.toFixed(2))}`)
        .join(` ${rule?.joined} `);

function report(title: string, rows: readonly Row[], features: readonly string[]): void {
    const several = rows.filter((row) => row.several);
    const one = rows.filter((row) => !row.several);
    out.println(`\n## ${title}: ${several.length} of ${rows.length} lines have several people\n`);

    const table = features.map((feature) => {
        const values = (list: readonly Row[]) => list.map((row) => row.features[feature]!);
        const wins = several.reduce(
            (sum, a) =>
                sum +
                one.reduce((all, b) => {
                    const difference = a.features[feature]! - b.features[feature]!;
                    return all + (difference > 0 ? 1 : difference === 0 ? 0.5 : 0);
                }, 0),
            0
        );
        const share = (list: readonly Row[]) => percent(values(list).filter((value) => value > 0).length, list.length);
        const rule = choose(rows, [feature], 1);
        return {
            auc: wins / Math.max(1, several.length * one.length),
            cells: [
                feature,
                (wins / Math.max(1, several.length * one.length)).toFixed(2),
                `${(median(values(several)) ?? 0).toFixed(2)} / ${(median(values(one)) ?? 0).toFixed(2)}`,
                `${share(several)} / ${share(one)}`,
                told(rule),
                cell(scoreOf(rows, rule)),
            ],
        };
    });
    out.println(
        formatTable(
            table.sort((a, b) => b.auc - a.auc).map((row) => row.cells),
            ["feature", "AUC", "median several / one", "not 0", "best on all lines", "found · right"],
            { alignRight: [1] }
        )
    );

    for (const size of [1, 2, 3]) {
        tested(`${size} feature${size > 1 ? "s" : ""}`, rows, (train) => choose(train, features, size));
    }
}

/** `--draws`, checked before the first search. */
let drawCount = 0;

/** Chooses a rule on one half of the meetings and reads it on the other half, for each draw. */
function tested(title: string, rows: readonly Row[], pick: (train: readonly Row[]) => Rule | undefined): void {
    let sum = EMPTY;
    let fitted = EMPTY;
    const bySide: Record<Row["side"], Score> = { mic: EMPTY, call: EMPTY };
    const draws: string[] = [];
    for (let draw = 1; draw <= drawCount; draw++) {
        const [train, test] = halves(rows, draw);
        const rule = pick(train);
        const score = scoreOf(test, rule);
        sum = add(sum, score);
        fitted = add(fitted, scoreOf(train, rule));
        for (const side of ["mic", "call"] as const) {
            bySide[side] = add(
                bySide[side],
                scoreOf(
                    test.filter((row) => row.side === side),
                    rule
                )
            );
        }

        draws.push(`    draw ${draw}: ${cell(score)}   ${told(rule)}`);
    }

    out.println(`\n${title}, chosen on one half: found · right`);
    out.println(`  on the half it was chosen on: ${cell(fitted)}`);
    out.println(`  on the other half:            ${cell(sum)}`);
    out.println(`    at the microphone: ${cell(bySide.mic)}`);
    out.println(`    on the call:       ${cell(bySide.call)}`);
    out.println(draws.slice(0, 5).join("\n"));
}

/**
 * Small families with a reason behind them: a second voice on the line's own side, or the other side speaks too, or a
 * third sign. Only the numbers are chosen, so less can be learnt by heart than in a free search.
 */
const FAMILIES = [
    ["secondShare", "bothLoudSec", "markChanges"],
    ["secondShare", "bothLoudSec", "bothWords"],
] as const;

/** Chosen by hand on the newest page on 2026-12-22, so its number there is too good. It waits for lines it never saw. */
const CANDIDATE: Rule = {
    joined: "or",
    tests: [
        { feature: "secondShare", atLeast: 0.25 },
        { feature: "bothLoudSec", atLeast: 1.5 },
        { feature: "bothWords", atLeast: 1 },
    ],
};

function family(rows: readonly Row[], features: (typeof FAMILIES)[number]): Rule | undefined {
    const [shares, louds, thirds] = features.map((feature) => [undefined, ...levels(rows, feature)]);
    let best: { rule: Rule; value: number } | undefined;
    for (const share of shares ?? []) {
        for (const loud of louds ?? []) {
            for (const third of thirds ?? []) {
                const tests = [share, loud, third].flatMap((atLeast, index) =>
                    atLeast === undefined ? [] : [{ feature: features[index]!, atLeast }]
                );
                const rule: Rule = { tests, joined: "or" };
                const value = tests.length ? reach(scoreOf(rows, rule)) : -1;
                if (!best || value > best.value) {
                    best = { rule, value };
                }
            }
        }
    }

    return best?.rule;
}

async function main(): Promise<void> {
    if (!env.tools.getHome()) {
        throw new Error("Set GENESIS_TOOLS_HOME to a copy of the store: opening a meeting can write into its folder.");
    }

    drawCount = parsePositiveInt("--draws")(args.draws);
    const store = new MeetingStore();
    const judged = Map.groupBy(judgedLines(), (row) => row.meeting);
    const window = Map.groupBy(readJson<{ rows: WindowRow[] }>(required("window")).rows, (row) => row.meeting);
    const rows: Row[] = [];
    for (const file of readdirSync(required("hearings")).sort()) {
        const id = basename(file, ".json");
        const given = judged.get(id);
        if (!given || !existsSync(store.path(id))) {
            continue;
        }

        rows.push(...(await featuresOf({ id, judged: given, rows: window.get(id) ?? [], store })));
    }

    if (args.out) {
        await Bun.write(args.out, SafeJSON.stringify(rows));
    }

    if (args["rows-only"]) {
        return;
    }

    const features = Object.keys(rows[0]?.features ?? {}).filter((name) => name !== "heard");
    const of = (clip: Clip) => rows.filter((row) => row.clip === clip);
    report("All judged lines", onePerLine(rows), features);
    report("Lines whose clip played one side", of("one side"), features);
    const both = of("both sides");
    report("Lines whose clip played both sides", both, features);
    for (const features of FAMILIES) {
        tested(features.join(" or "), both, (train) => family(train, features));
    }

    for (const side of ["mic", "call"] as const) {
        const own = both.filter((row) => row.side === side);
        out.println(`  ${side}: ${own.filter((row) => row.several).length} of ${own.length} lines have several people`);
    }

    out.println(`\nThe candidate: ${told(CANDIDATE)}`);
    for (const clip of ["both sides", "one side"] as const) {
        const parts = CANDIDATE.tests.map((test) => {
            const score = scoreOf(of(clip), { joined: "or", tests: [test] });
            return `${test.feature} right ${score.right}/${score.found}`;
        });
        out.println(`  clip with ${clip}: ${cell(scoreOf(of(clip), CANDIDATE))}   ${parts.join(", ")}`);
    }

    // The older pages are other lines of other days: a number from them meets the newest page without having seen it.
    const onBoth = new Set(both.map((row) => `${row.meeting}#${row.line}`));
    const oneSideOnly = of("one side").filter((row) => !onBoth.has(`${row.meeting}#${row.line}`));
    const older = choose(oneSideOnly, ["secondShare"], 1);
    out.println(
        `\nChosen on the pages with one side, read on the page with both: ${cell(scoreOf(both, older))}   ${told(older)}`
    );
}

if (import.meta.main) {
    await main();
}
