/**
 * The truth ledger: every transcript line a human named, from three sources, never overwritten and never resolved.
 *
 *   bun scripts/benchmarks/meetings/diar/ledger.ts build [--answers <file>...] [--pages <dir>] [--listening <file>]
 *     [--out <file>]
 *
 * Sources:
 * - `record`: the lines a person decided in the meeting records (`collectTruth`), read from the store without writing.
 *   Records of one source meeting count once: the one with the most decided lines is kept.
 * - `listening`: answers of the earlier listening pages. `--listening` (default BENCH/truth/listening-sources.json)
 *   lists them, because the files and their record ids hold names and live outside the repository:
 *   `{ "sources": [{ "meeting": <record id>, "answers": <file>, "slots": <page data file> } |
 *   { "meeting": <record id>, "key": <answer key with startSec, endSec, speaker, scope> }] }`.
 * - `page`: the exports of the room-truth page (`{ check: "room-truth-v1", answers: [...] }`). An answer holds the side
 *   its clip came from; the exports before 2026-12-22 do not, so their rows are `unknown`. Every `*.json` in
 *   `--pages` (default BENCH/truth/pages) is read on each build, so a saved export stays in the ledger for good;
 *   `--answers` adds a file from another place.
 *
 * Names pass through the merges of the store's people book, so an alias and its person are one name. An answer of
 * "several people" or "someone else" stays a row (person `several` or `someone-else`); "cannot tell" is dropped.
 * Two ear answers that name one line differently, of one source or of two, become a conflict that holds every row; the
 * ledger never picks, and a scorer counts the line as neither right nor wrong. A record row takes no part in that: the
 * ear says where the record is wrong, so those lines are the ones the gate needs most.
 *
 * `listening` and `page` rows are ear truth: a person heard that very line. A `record` row keeps the answer that named
 * it and how many lines that answer named, because one answer often names a whole voice, and some of its lines are
 * another person's. A scorer reports the two apart (`truthOf`, `TRUTH_PARTS`), and ear truth is the gate.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { PEOPLE_FILE, parsePeopleBook } from "@genesiscz/utils/meetings/people-book";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { sourceRefOf } from "../../../../src/meetings/lib/sources";
import { collectTruth } from "../truth";
import { lineOfClip } from "./lines";
import type { LineTruth, PersonTruth, TruthConflict, TruthLedger, TruthSource } from "./types";

/** An answer whose line starts further than this from the answer's start is about another line. */
const ANSWER_MATCH_SEC = 2;
/** How far before a clip the line that holds it may start. */
const CLIP_LINE_BACK_SEC = 120;

export const SEVERAL = "several";
export const SOMEONE_ELSE = "someone-else";

interface ListeningSource {
    meeting: string;
    answers?: string;
    slots?: string;
    key?: string;
}

interface SlotEntry {
    index: number;
    input?: string;
    people?: Array<{ value: string; label: string }>;
}

interface Opened {
    record: MeetingRecord;
    origin: string;
    lines: TranscriptLines;
}

/** BENCH: the benchmark data of the user's own GenesisTools home. */
function benchDir(): string {
    return genesisToolsDirIn(homedir(), "benchmarks", "meetings");
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

/**
 * Rows of one source that repeat a meeting, a line, a clip side and a person, spelled alike, are one row. Two spellings
 * both stay: `sameName` is not transitive, so folding one could hide an answer that disagrees with the other.
 */
export function assembleLedger(rows: readonly LineTruth[], builtAt: string): Omit<TruthLedger, "duplicates"> {
    const lines: LineTruth[] = [];
    for (const held of rowsByLine(rows).values()) {
        for (const [i, row] of held.entries()) {
            const repeats = (other: LineTruth) =>
                other.source === row.source && other.side === row.side && other.person === row.person;
            if (!held.slice(0, i).some(repeats)) {
                lines.push(row);
            }
        }
    }

    return { version: 1, builtAt, lines, conflicts: conflictsOf(lines) };
}

function rowsByLine(rows: readonly LineTruth[]): Map<string, LineTruth[]> {
    return Map.groupBy(rows, (row) => `${row.meeting}#${row.line}`);
}

/**
 * The lines that two ear answers name differently. The scorers ask the rows and not the ledger's own list, because an
 * older ledger lists other conflicts.
 */
export function conflictsOf(rows: readonly LineTruth[]): TruthConflict[] {
    return [...rowsByLine(rows).values()].flatMap((held) => {
        const ears = held.filter((row) => row.source !== "record");
        // Every pair, so the order of the answers never decides.
        const differ = ears.some((row, i) => ears.slice(i + 1).some((other) => !sameName(row.person, other.person)));
        return differ ? [{ meeting: ears[0]!.meeting, line: ears[0]!.line, rows: held }] : [];
    });
}

/**
 * The person of the first ear answer of each line of a meeting whose answers disagree. Not truth: a score prints how
 * these lines would have counted, so that leaving them out never reads as a gain.
 */
export function conflictTruth(truth: TruthLedger, meeting: string): Map<number, PersonTruth> {
    return new Map(
        conflictsOf(truth.lines.filter((row) => row.meeting === meeting)).flatMap(({ line, rows }) => {
            const first = rows.find(
                (row) => row.source !== "record" && row.person !== SEVERAL && row.person !== SOMEONE_ELSE
            );
            return first ? [[line, kindOf(first)] as const] : [];
        })
    );
}

/**
 * Ledger lines of one meeting: one person per line and how a person named it, conflicts and non-persons left out. An
 * ear answer decides its line, whatever the record says: a line where the ear heard several people, or somebody it
 * could not name, has no person, and never the record's.
 */
export function truthOf(truth: TruthLedger, meeting: string): Map<number, PersonTruth> {
    const rows = truth.lines.filter((row) => row.meeting === meeting);
    const conflicts = new Set(conflictsOf(rows).map((conflict) => conflict.line));
    const lines = new Map<number, PersonTruth>();
    for (const [first, ...others] of rowsByLine(rows).values()) {
        const row = [first!, ...others].find((one) => one.source !== "record") ?? first!;
        if (!conflicts.has(row.line) && row.person !== SEVERAL && row.person !== SOMEONE_ELSE) {
            lines.set(row.line, kindOf(row));
        }
    }

    return lines;
}

/**
 * The person of each line, for every meeting the ledger holds a row of. A meeting whose rows are all refused (conflicts,
 * several people, somebody unnamed) has an empty entry: it was judged, so nobody may take its truth from the record.
 */
export function peopleByLine(truth: TruthLedger): Map<string, Map<number, string>> {
    const meetings = new Set(truth.lines.map((row) => row.meeting));
    return new Map(
        [...meetings].map((meeting) => [
            meeting,
            new Map([...truthOf(truth, meeting)].map(([line, { person }]) => [line, person])),
        ])
    );
}

/** One key per source meeting. Two providers may use one id, and a record without a source is only itself. */
export function sourceKeyOf(record: MeetingRecord): string {
    const ref = sourceRefOf(record);
    return ref ? `source:${ref.sourceId}:${ref.sourceMeetingId}` : `record:${record.id}`;
}

function kindOf(row: LineTruth): PersonTruth {
    const kind = row.source === "record" ? "record" : "ear";
    return { person: row.person, kind, strong: kind === "ear" || row.answerLines === 1 };
}

/**
 * The parts a scorer reports, never summed: ear truth decides (the gate), record truth stands beside it, and
 * `one-line` is the part of the record truth whose answer named that line alone.
 */
export const TRUTH_PARTS = ["ear", "record", "one-line"] as const;
export type TruthPart = (typeof TRUTH_PARTS)[number];

export function inPart(truth: PersonTruth, part: TruthPart): boolean {
    return part === "one-line" ? truth.kind === "record" && truth.strong : truth.kind === part;
}

/** Person per line of one part of the truth. */
export function truthPart(truth: ReadonlyMap<number, PersonTruth>, part: TruthPart): Map<number, string> {
    return new Map([...truth].flatMap(([line, row]) => (inPart(row, part) ? [[line, row.person] as const] : [])));
}

export function canonicalNames(storeRoot: string): (name: string) => string {
    const file = join(storeRoot, PEOPLE_FILE);
    const merges = existsSync(file) ? parsePeopleBook(readFileSync(file, "utf8"), file).data.merges : [];
    return (name) => {
        const merge = merges.find((one) => one.people.some((person) => sameName(person.name, name)));
        return merge?.name ?? name;
    };
}

function open(store: MeetingStore, record: MeetingRecord): Opened | undefined {
    const copy = join(store.root, record.id, "source-copy", "meeting.json");
    if (!existsSync(copy)) {
        return undefined;
    }

    const source = readJson<{ value?: { transcript?: ConstructorParameters<typeof TranscriptLines>[0] } }>(copy);
    const transcript = source.value?.transcript;
    if (!transcript?.length) {
        return undefined;
    }

    return { record, origin: join(store.root, record.id, "meeting.json"), lines: new TranscriptLines(transcript) };
}

function recordRows(opened: Opened, canonical: (name: string) => string): LineTruth[] {
    const { record, lines, origin } = opened;
    const { truth } = collectTruth({ record, lines, relayed: new Set() });
    const items = new Map(record.items.map((item) => [item.id, item]));
    const rows: LineTruth[] = [];
    for (const [index, decided] of [...truth.entries()].sort((a, b) => a[0] - b[0])) {
        const span = lines.span(index);
        if (!span) {
            continue;
        }

        const item = decided.item ? items.get(decided.item) : undefined;
        const seat = item?.kind === "speaker-range" ? item.evidence?.seat : undefined;
        rows.push({
            meeting: record.id,
            line: index,
            fromSec: span.fromSec,
            toSec: span.toSec,
            person: canonical(decided.speaker),
            source: "record",
            origin,
            ...(decided.at ? { decidedAt: decided.at } : {}),
            side: seat === "mic" ? "room" : seat === "call" ? "call" : "unknown",
            answer: decided.answer,
            answerLines: decided.answerLines,
        });
    }
    return rows;
}

function answerPerson(answer: string | number, labels: Map<string, string> | undefined): string | undefined {
    if (typeof answer === "number" || /^\d+$/.test(answer)) {
        return labels?.get(String(answer));
    }

    switch (answer) {
        case "multiple":
        case SEVERAL:
            return SEVERAL;
        case "other":
        case SOMEONE_ELSE:
            return SOMEONE_ELSE;
        default:
            return undefined;
    }
}

/**
 * The line an answer is about, found by its saved clip and never by its saved line number: a page can number the lines
 * of an older cut of the transcript. Undefined when no one line can be told.
 */
function lineOfAnswer(lines: TranscriptLines, clip: { from: number; to?: number }): number | undefined {
    const startingNear = (reach: number) =>
        lines.startingBetween(clip.from - reach, clip.from + reach).map(({ index }) => index);
    const only = (found: number[]) => (found.length === 1 ? found[0] : undefined);
    const { to } = clip;
    if (to === undefined) {
        const exact = startingNear(LINE_AT_TOLERANCE_SEC);
        return exact.length ? only(exact) : only(startingNear(ANSWER_MATCH_SEC));
    }

    const held = lineOfClip(
        lines.startingBetween(clip.from - CLIP_LINE_BACK_SEC, to).flatMap(({ index }) => {
            const span = lines.span(index);
            return span ? [{ index, ...span }] : [];
        }),
        { fromSec: clip.from, toSec: to }
    );
    return (
        held ??
        only(
            startingNear(LINE_AT_TOLERANCE_SEC).filter(
                (index) => Math.abs((lines.span(index)?.toSec ?? Number.NaN) - to) <= LINE_AT_TOLERANCE_SEC
            )
        )
    );
}

function listeningRows(options: {
    source: ListeningSource;
    opened: Opened;
    canonical: (name: string) => string;
    unmatched: string[];
}): LineTruth[] {
    const { source, opened, canonical, unmatched } = options;
    const rows: LineTruth[] = [];
    const add = (input: { line: number; person: string; origin: string; side?: LineTruth["side"] }) => {
        const span = opened.lines.span(input.line);
        if (!span) {
            return;
        }

        rows.push({
            meeting: source.meeting,
            line: input.line,
            fromSec: span.fromSec,
            toSec: span.toSec,
            person: input.person === SEVERAL || input.person === SOMEONE_ELSE ? input.person : canonical(input.person),
            source: "listening",
            origin: input.origin,
            decidedAt: statSync(input.origin).mtime.toISOString(),
            side: input.side ?? "unknown",
        });
    };

    if (source.answers) {
        const file = readJson<{
            input?: string;
            answers: Array<{ index: number; from: number; to?: number; answer: string | number }>;
        }>(source.answers);
        // A page data file is a list of entries, or `{ entries, people }` with one choice list for every entry.
        const slots = source.slots
            ? readJson<SlotEntry[] | { entries?: SlotEntry[]; people?: SlotEntry["people"] }>(source.slots)
            : undefined;
        const entries = Array.isArray(slots) ? slots : (slots?.entries ?? []);
        for (const answer of file.answers) {
            const entry = entries.find(
                (one) => one.index === answer.index && (!one.input || !file.input || one.input === file.input)
            );
            const people = entry?.people ?? (slots && !Array.isArray(slots) ? slots.people : undefined);
            const labels = people ? new Map(people.map((person) => [person.value, person.label])) : undefined;
            const person = answerPerson(answer.answer, labels);
            const line = lineOfAnswer(opened.lines, answer);
            if (line === undefined) {
                unmatched.push(
                    `${source.answers} line ${answer.index} at ${answer.from} s: no one line of the record is this clip`
                );
                continue;
            }

            if (person) {
                add({ line, person, origin: source.answers });
            } else if (labels === undefined || typeof answer.answer === "number" || /^\d+$/.test(answer.answer)) {
                unmatched.push(
                    `${source.answers} line ${answer.index}: answer ${answer.answer} has no name on its page`
                );
            }
        }
    }

    if (source.key) {
        const key = readJson<{ entries: Array<{ startSec: number; endSec: number; speaker: string; scope?: string }> }>(
            source.key
        );
        for (const entry of key.entries) {
            const found = opened.lines.startingBetween(entry.startSec - LINE_AT_TOLERANCE_SEC, entry.endSec);
            if (!found.length) {
                unmatched.push(`${source.key} ${entry.startSec} to ${entry.endSec} s: no line starts there`);
                continue;
            }

            for (const { index } of found) {
                add({ line: index, person: entry.scope === "multiple" ? SEVERAL : entry.speaker, origin: source.key });
            }
        }
    }

    return rows;
}

export function pageRows(options: {
    file: string;
    opened: ReadonlyMap<string, Pick<Opened, "lines">>;
    canonical: (name: string) => string;
    unmatched: string[];
}): LineTruth[] {
    const { file, opened, canonical, unmatched } = options;
    const exported = readJson<{
        check: string;
        answers: Array<{ meeting: string; line: number; from: number; to: number; answer: string; side?: string }>;
    }>(file);
    if (exported.check !== "room-truth-v1") {
        throw new Error(`${file} is not a room-truth-v1 export (check ${exported.check})`);
    }

    const rows: LineTruth[] = [];
    const decidedAt = statSync(file).mtime.toISOString();
    for (const answer of exported.answers) {
        const person =
            answerPerson(answer.answer, undefined) ??
            (answer.answer === "cannot-tell" ? undefined : canonical(answer.answer));
        const lines = opened.get(answer.meeting)?.lines;
        const line = lines && lineOfAnswer(lines, answer);
        if (line === undefined) {
            unmatched.push(
                `${file} ${answer.meeting} line ${answer.line}: no one line is the clip at ${answer.from} s`
            );
            continue;
        }

        if (person) {
            rows.push({
                meeting: answer.meeting,
                line,
                fromSec: answer.from,
                toSec: answer.to,
                person,
                source: "page",
                origin: file,
                decidedAt,
                side: answer.side === "room" || answer.side === "call" ? answer.side : "unknown",
            });
        }
    }
    return rows;
}

async function build(): Promise<void> {
    const args = parseArgs({
        args: process.argv.slice(3),
        options: {
            answers: { type: "string", multiple: true, default: [] },
            listening: { type: "string", default: join(benchDir(), "truth", "listening-sources.json") },
            pages: { type: "string", default: join(benchDir(), "truth", "pages") },
            out: { type: "string", default: join(benchDir(), "truth", "ledger.json") },
        },
    }).values;

    const store = new MeetingStore();
    const canonical = canonicalNames(store.root);
    const opened = new Map<string, Opened>();
    for (const record of store.list()) {
        const one = open(store, record);
        if (one) {
            opened.set(record.id, one);
        }
    }

    // One source meeting counts once: keep the record a person worked in (the most decided lines).
    const recordTruth = new Map([...opened.values()].map((one) => [one.record.id, recordRows(one, canonical)]));
    const bySource = Map.groupBy(
        [...opened.values()].map((one) => one.record),
        sourceKeyOf
    );

    const duplicates: Array<{ kept: string; others: string[] }> = [];
    const rows: LineTruth[] = [];
    let droppedCopyRows = 0;
    for (const records of bySource.values()) {
        const ranked = records
            .map((record) => record.id)
            .sort(
                (a, b) => (recordTruth.get(b)?.length ?? 0) - (recordTruth.get(a)?.length ?? 0) || a.localeCompare(b)
            );
        const [kept, ...others] = ranked as [string, ...string[]];
        rows.push(...(recordTruth.get(kept) ?? []));
        droppedCopyRows += others.reduce((sum, id) => sum + (recordTruth.get(id)?.length ?? 0), 0);
        if (others.length) {
            duplicates.push({ kept, others });
        }
    }

    const unmatched: string[] = [];
    if (existsSync(args.listening)) {
        for (const source of readJson<{ sources: ListeningSource[] }>(args.listening).sources) {
            const one = opened.get(source.meeting);
            if (!one) {
                unmatched.push(`${args.listening}: no record ${source.meeting}`);
                continue;
            }

            rows.push(...listeningRows({ source, opened: one, canonical, unmatched }));
        }
    } else {
        out.log.warn(`no listening sources at ${args.listening}`);
    }

    const saved = existsSync(args.pages)
        ? readdirSync(args.pages)
              .filter((name) => name.endsWith(".json"))
              .sort()
              .map((name) => join(args.pages, name))
        : [];
    const exports = [...new Set([...saved, ...args.answers].map((file) => resolve(file)))];
    for (const file of exports) {
        rows.push(...pageRows({ file, opened, canonical, unmatched }));
    }

    const ledger: TruthLedger = { ...assembleLedger(rows, new Date().toISOString()), duplicates };
    mkdirSync(dirname(args.out), { recursive: true, mode: 0o700 });
    writeFileSync(args.out, SafeJSON.stringify(ledger, null, 1), { mode: 0o600 });

    const sources: TruthSource[] = ["record", "listening", "page"];
    out.log.info(`ledger written to ${args.out} (${exports.length} page exports)`);
    for (const source of sources) {
        const own = ledger.lines.filter((line) => line.source === source);
        out.log.info(`${source}: ${own.length} lines in ${new Set(own.map((line) => line.meeting)).size} meetings`);
    }
    out.log.info(
        `conflicts: ${ledger.conflicts.length} lines; duplicates: ${duplicates.length} source meetings with copies ` +
            `(${duplicates.reduce((sum, one) => sum + one.others.length, 0)} records left out, ${droppedCopyRows} of their lines); ` +
            `repeated rows folded: ${rows.length - ledger.lines.length}`
    );
    for (const line of unmatched) {
        out.log.warn(`unmatched answer: ${line}`);
    }
}

if (import.meta.main) {
    const phase = process.argv[2];
    if (phase !== "build") {
        throw new Error(
            "usage: ledger.ts build [--answers <file>...] [--pages <dir>] [--listening <file>] [--out <file>]"
        );
    }

    await build();
}
