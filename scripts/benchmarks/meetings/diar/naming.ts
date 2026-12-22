/**
 * The naming benchmark: who is named right, named wrong and left unknown, for today's naming of each line alone
 * (`nameByVoice`) and for the naming of whole groups (`nameGroups`), on the same groups and the same prints.
 *
 *   bun scripts/benchmarks/meetings/diar/naming.ts embed --corpus ami-sdm|own [--groups <a,b>] [--shard <i>/<n>]
 *   bun scripts/benchmarks/meetings/diar/naming.ts score --corpus ami-sdm [--groups <a,b>] [--series tune|report|all]
 *   bun scripts/benchmarks/meetings/diar/naming.ts score --corpus own [--groups <a,b>] [--library cold|as-is]
 *       [--without <file>]   (a JSON list of `{ id }` rows: library samples left out, to measure a library audit)
 *       [--prints same-track|any-seat] [--cohort library|library+ami]
 *   bun scripts/benchmarks/meetings/diar/naming.ts tune [--groups <a,b>]
 *   bun scripts/benchmarks/meetings/diar/naming.ts tune-strangers [--groups <a,b>]
 *
 * AMI: the four people of a series return in its meetings a to d. The prints of each person come from the reference
 * turns of one meeting, and the groups of each other meeting of the series are named. A group source is `reference`
 * (the true turns, the upper bound) or a folder of BENCH/hypotheses. Scored on reference speech time.
 *
 * Own: the room microphone of the owner's meetings, the saved voice library (read only) and the truth ledger. Scored
 * on the ledger's room lines, ear truth and record truth apart (ear truth decides). Nothing is written outside BENCH/naming, and no sample is saved from any result.
 *
 * Tuning uses the development series and the test series IS1009 and ES2004. Reports use TS3003 and EN2002.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { localVoiceBackend, prepareVoiceModel } from "@genesiscz/utils/meetings/voice";
import { readVoiceLibrary, type SampleSource, type VoicePrint } from "@genesiscz/utils/meetings/voice-library";
import type { VoiceStore } from "@genesiscz/utils/meetings/voice-store";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import {
    type GroupCandidate,
    type GroupNamingRule,
    type GroupVoice,
    groupNaming,
    nameGroupLines,
    nameGroupsWith,
    poolVoice,
} from "../../../../src/meetings/lib/engine/identity/GroupNaming";
import type { LineLabel } from "../../../../src/meetings/lib/speaker-labels/types";
import { nameByVoice, type VoiceLine } from "../../../../src/meetings/lib/voice-names";
import { inPart, SEVERAL, SOMEONE_ELSE, TRUTH_PARTS, type TruthPart, truthOf } from "./ledger";
import { parseRttm } from "./rttm";
import type { PersonTruth, SpeakerTurn, TruthLedger } from "./types";

const RATE = 16000;
/** Turns of one group closer than this are one line, as a transcript writes them. */
const JOIN_GAP_SEC = 0.5;
const MAX_LINE_SEC = 15;
/** The engine's own limits of a line it embeds (`embedChunk` in `@genesiscz/utils/meetings/voice`). */
const LINE_MIN_SEC = 1.5;
const LINE_MAX_SEC = 60;
/** A clean piece shorter than this adds no vector to its group. */
const PIECE_MIN_SEC = 1;
const PRINTS_PER_PERSON = 10;
const PRINT_MIN_SEC = 3;
const FRAME_SEC = 0.01;
const REPORT_SERIES = ["TS3003", "EN2002"];
const DEFAULT_AMI_GROUPS = "reference,fluid-default,sherpa2-count,recording,sherpa2-default";
const DEFAULT_OWN_GROUPS = "fluid-default,sherpa2-default";

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs({
    args: rest,
    options: {
        corpus: { type: "string", default: "ami-sdm" },
        groups: { type: "string" },
        series: { type: "string", default: "report" },
        shard: { type: "string", default: "0/1" },
        library: { type: "string", default: "cold" },
        without: { type: "string" },
        prints: { type: "string", default: "same-track" },
        cohort: { type: "string", default: "library" },
        out: { type: "string" },
        rule: { type: "string" },
        detail: { type: "boolean", default: false },
    },
}).values;

const bench = genesisToolsDir("benchmarks", "meetings");
const voiceSettings = meetingsConfigSchema.parse({}).global.speakerLabels.voice;

interface Span {
    readonly start: number;
    readonly end: number;
}
interface Line extends Span {
    readonly group: string;
}
interface VoicedLine extends Line {
    readonly index: number;
    readonly vector?: number[];
}
interface Shown extends Span {
    readonly person?: string;
    readonly kind: "named" | "guess" | "unknown";
    /** Today's label that the product shows for review and never applies (review-only, or a guess by exclusion). */
    readonly review?: boolean;
}

/** The names as the product applies them: a review-only label of today's naming counts as a guess. */
const asApplied = (shown: readonly Shown[]): Shown[] =>
    shown.map((line) => (line.review && line.kind === "named" ? { ...line, kind: "guess" } : line));

function readJson<T>(path: string): T {
    return SafeJSON.parse(readFileSync(path, "utf8")) as T;
}

/** 16-bit PCM, one channel, 16 kHz: the format of every benchmark file. */
function readWav(path: string): Float32Array {
    const bytes = readFileSync(path);
    let at = 12;
    let data: { from: number; length: number } | undefined;
    while (at + 8 <= bytes.length) {
        const id = bytes.toString("ascii", at, at + 4);
        const size = bytes.readUInt32LE(at + 4);
        if (id === "fmt ") {
            const format = bytes.readUInt16LE(at + 8);
            const channels = bytes.readUInt16LE(at + 10);
            const rate = bytes.readUInt32LE(at + 12);
            const bits = bytes.readUInt16LE(at + 22);
            if (format !== 1 || channels !== 1 || rate !== RATE || bits !== 16) {
                throw new Error(
                    `${path}: expected 16 kHz mono 16-bit PCM, got ${rate} Hz, ${channels} ch, ${bits} bit`
                );
            }
        }

        if (id === "data") {
            data = { from: at + 8, length: Math.min(size, bytes.length - at - 8) };
            break;
        }

        at += 8 + size + (size % 2);
    }

    if (!data) {
        throw new Error(`${path}: no data chunk`);
    }

    const samples = new Float32Array(data.length >> 1);
    for (let i = 0; i < samples.length; i++) {
        samples[i] = bytes.readInt16LE(data.from + i * 2) / 32768;
    }
    return samples;
}

/** The vectors of one audio file, kept beside the benchmark data so a second run embeds nothing. */
class Voices {
    private readonly keys = new Map<string, number>();
    private vectors: number[][] = [];
    private samples?: Float32Array;
    private added = 0;
    static model = "";

    constructor(
        private readonly audio: string,
        private readonly cache: string
    ) {
        if (existsSync(`${cache}.json`) && existsSync(`${cache}.f32`)) {
            const index = readJson<{ dimension: number; keys: string[] }>(`${cache}.json`);
            const raw = readFileSync(`${cache}.f32`);
            const floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
            index.keys.forEach((key, i) => {
                this.keys.set(key, i);
                this.vectors.push(Array.from(floats.subarray(i * index.dimension, (i + 1) * index.dimension)));
            });
        }
    }

    /** Undefined when the span is quiet or too short for the model. */
    vector(span: Span): number[] | undefined {
        const key = `${Math.round(span.start * 1000)}-${Math.round(span.end * 1000)}`;
        let at = this.keys.get(key);
        if (at === undefined) {
            this.samples ??= readWav(this.audio);
            const backend = localVoiceBackend();
            Voices.model = backend.model;
            const from = Math.max(0, Math.round(span.start * RATE));
            const to = Math.min(this.samples.length, Math.round(span.end * RATE));
            const result = to - from >= RATE / 2 ? backend.embed(this.samples.subarray(from, to)) : undefined;
            at = this.vectors.length;
            this.vectors.push(result && "embedding" in result ? result.embedding : []);
            this.keys.set(key, at);
            this.added++;
        }

        const vector = this.vectors[at]!;
        return vector.length ? vector : undefined;
    }

    save(): number {
        if (!this.added) {
            return 0;
        }

        const dimension = this.vectors.find((vector) => vector.length)?.length ?? 0;
        const floats = new Float32Array(this.vectors.length * dimension);
        this.vectors.forEach((vector, i) => {
            floats.set(vector, i * dimension);
        });
        mkdirSync(join(this.cache, ".."), { recursive: true, mode: 0o700 });
        writeFileSync(`${this.cache}.f32.tmp`, new Uint8Array(floats.buffer), { mode: 0o600 });
        renameSync(`${this.cache}.f32.tmp`, `${this.cache}.f32`);
        const keys = [...this.keys.keys()];
        writeFileSync(`${this.cache}.json.tmp`, SafeJSON.stringify({ dimension, keys }), { mode: 0o600 });
        renameSync(`${this.cache}.json.tmp`, `${this.cache}.json`);
        const added = this.added;
        this.added = 0;
        this.samples = undefined;
        return added;
    }
}

const voicesByItem = new Map<string, Voices>();
function voicesOf(corpus: string, item: string): Voices {
    const key = `${corpus}/${item}`;
    let voices = voicesByItem.get(key);
    if (!voices) {
        const audio =
            corpus === "own"
                ? join(bench, "own", item, "mic.wav")
                : join(bench, "corpora", corpus, "audio", `${item}.wav`);
        voices = new Voices(audio, join(bench, "naming", "embeddings", corpus, item));
        voicesByItem.set(key, voices);
    }
    return voices;
}

function saveVoices(): void {
    for (const voices of voicesByItem.values()) {
        voices.save();
    }
}

function turnsOf(corpus: string, source: string, item: string): SpeakerTurn[] | undefined {
    const folders =
        source === "reference"
            ? ["test", "dev"].map((split) => join(bench, "corpora", corpus, "reference", split))
            : // `run.ts diarize --corpus own` writes the split `test`; the outside tools' runs wrote `all`.
              (corpus === "own" ? ["test", "all"] : ["test"]).map((split) =>
                  join(bench, "hypotheses", source, corpus, split)
              );
    for (const folder of folders) {
        const path = join(folder, `${item}.rttm`);
        if (existsSync(path)) {
            return [...parseRttm(readFileSync(path, "utf8")).values()].flat();
        }
    }
    return undefined;
}

/** Turns of one group that follow each other closely become one line; a long run is cut, as a transcript cuts it. */
function linesOf(turns: readonly SpeakerTurn[]): Line[] {
    const lines: Line[] = [];
    const byGroup = new Map<string, SpeakerTurn[]>();
    for (const turn of turns) {
        byGroup.set(turn.speaker, [...(byGroup.get(turn.speaker) ?? []), turn]);
    }
    for (const [group, own] of byGroup) {
        own.sort((a, b) => a.start - b.start);
        let open: { start: number; end: number } | undefined;
        const close = () => {
            if (!open) {
                return;
            }

            const parts = Math.ceil((open.end - open.start) / MAX_LINE_SEC);
            const step = (open.end - open.start) / parts;
            for (let i = 0; i < parts; i++) {
                lines.push({ group, start: open.start + i * step, end: open.start + (i + 1) * step });
            }
            open = undefined;
        };
        for (const turn of own) {
            if (open && turn.start - open.end <= JOIN_GAP_SEC && turn.end - open.start <= MAX_LINE_SEC) {
                open.end = Math.max(open.end, turn.end);
                continue;
            }

            close();
            open = { start: turn.start, end: turn.end };
        }
        close();
    }
    return lines.sort((a, b) => a.start - b.start);
}

/** The spans where two or more groups speak at once. */
function overlapsOf(turns: readonly SpeakerTurn[]): Span[] {
    const edges = turns.flatMap((turn) => [
        { at: turn.start, step: 1, group: turn.speaker },
        { at: turn.end, step: -1, group: turn.speaker },
    ]);
    edges.sort((a, b) => a.at - b.at || a.step - b.step);
    const active = new Map<string, number>();
    const spans: Span[] = [];
    let from: number | undefined;
    for (const edge of edges) {
        const count = (active.get(edge.group) ?? 0) + edge.step;
        if (count > 0) {
            active.set(edge.group, count);
        } else {
            active.delete(edge.group);
        }

        if (active.size >= 2 && from === undefined) {
            from = edge.at;
        } else if (active.size < 2 && from !== undefined) {
            if (edge.at > from) {
                spans.push({ start: from, end: edge.at });
            }
            from = undefined;
        }
    }
    return spans;
}

/** The parts of each line where only its own group speaks. */
function cleanPieces(lines: readonly Line[], overlaps: readonly Span[]): Line[] {
    const pieces: Line[] = [];
    let first = 0;
    for (const line of lines) {
        while (first < overlaps.length && overlaps[first]!.end <= line.start) {
            first++;
        }
        let at = line.start;
        for (let i = first; i < overlaps.length && overlaps[i]!.start < line.end; i++) {
            if (overlaps[i]!.start - at >= PIECE_MIN_SEC) {
                pieces.push({ group: line.group, start: at, end: overlaps[i]!.start });
            }
            at = Math.max(at, overlaps[i]!.end);
        }
        if (line.end - at >= PIECE_MIN_SEC) {
            pieces.push({ group: line.group, start: at, end: line.end });
        }
    }
    return pieces;
}

interface Grouped {
    readonly lines: VoicedLine[];
    readonly groups: GroupVoice[];
    readonly pieces: Array<Line & { vector: number[] }>;
}

/** Lines with the vector the engine would cut for each, and one pooled vector for each group. */
function groupedVoices(voices: Voices, turns: readonly SpeakerTurn[]): Grouped {
    const lines = linesOf(turns);
    const voiced = lines.map((line, index): VoicedLine => {
        const seconds = line.end - line.start;
        const vector = seconds >= LINE_MIN_SEC && seconds <= LINE_MAX_SEC ? voices.vector(line) : undefined;
        return { ...line, index, vector };
    });
    const pieces = cleanPieces(lines, overlapsOf(turns)).flatMap((piece) => {
        const vector = voices.vector(piece);
        return vector ? [{ ...piece, vector }] : [];
    });
    const byGroup = new Map<string, Array<{ vector: number[]; seconds: number }>>();
    for (const piece of pieces) {
        const own = byGroup.get(piece.group) ?? [];
        own.push({ vector: piece.vector, seconds: piece.end - piece.start });
        byGroup.set(piece.group, own);
    }
    const groups = [...byGroup].flatMap(([group, own]) => {
        const pooled = poolVoice(own);
        return pooled ? [{ group, ...pooled }] : [];
    });
    return { lines: voiced, groups, pieces };
}

/** The prints of each speaker of a reference: clean pieces spread over the meeting, as saved lines are. */
function referencePrints(grouped: Grouped): Map<string, Array<Span & { vector: number[] }>> {
    const prints = new Map<string, Array<Span & { vector: number[] }>>();
    for (const piece of grouped.pieces) {
        if (piece.end - piece.start >= PRINT_MIN_SEC) {
            prints.set(piece.group, [...(prints.get(piece.group) ?? []), piece]);
        }
    }
    for (const [speaker, own] of prints) {
        const step = Math.max(1, own.length / PRINTS_PER_PERSON);
        prints.set(
            speaker,
            Array.from({ length: Math.min(PRINTS_PER_PERSON, own.length) }, (_, i) => own[Math.floor(i * step)]!)
        );
    }
    return prints;
}

interface Tally {
    right: number;
    wrong: number;
    guessRight: number;
    guessWrong: number;
    unknown: number;
    /** Reference speech with no line of the groups over it. */
    uncovered: number;
}
const emptyTally = (): Tally => ({ right: 0, wrong: 0, guessRight: 0, guessWrong: 0, unknown: 0, uncovered: 0 });
function addTally(sum: Tally, other: Tally): Tally {
    for (const key of Object.keys(sum) as Array<keyof Tally>) {
        sum[key] += other[key];
    }
    return sum;
}

/** Every second of reference speech falls into one outcome, by the names of the lines over it. */
function speechTally(reference: readonly SpeakerTurn[], shown: readonly Shown[]): Tally {
    const people = new Map<string, number>();
    const bit = (person: string) => {
        if (!people.has(person)) {
            people.set(person, 1 << Math.min(people.size, 30));
        }
        return people.get(person)!;
    };
    const end = Math.max(0, ...reference.map((turn) => turn.end), ...shown.map((line) => line.end));
    const frames = Math.ceil(end / FRAME_SEC) + 1;
    const named = new Int32Array(frames);
    const guessed = new Int32Array(frames);
    const covered = new Uint8Array(frames);
    for (const line of shown) {
        const from = Math.round(line.start / FRAME_SEC);
        const to = Math.round(line.end / FRAME_SEC);
        const mask = line.person && line.kind !== "unknown" ? bit(line.person) : 0;
        for (let frame = from; frame < to; frame++) {
            covered[frame] = 1;
            if (line.kind === "named") {
                named[frame]! |= mask;
            } else {
                guessed[frame]! |= mask;
            }
        }
    }
    const tally = emptyTally();
    for (const turn of reference) {
        const mask = bit(turn.speaker);
        const to = Math.round(turn.end / FRAME_SEC);
        for (let frame = Math.round(turn.start / FRAME_SEC); frame < to; frame++) {
            const key: keyof Tally =
                named[frame]! & mask
                    ? "right"
                    : guessed[frame]! & mask
                      ? "guessRight"
                      : named[frame]
                        ? "wrong"
                        : guessed[frame]
                          ? "guessWrong"
                          : covered[frame]
                            ? "unknown"
                            : "uncovered";
            tally[key] += FRAME_SEC;
        }
    }
    return tally;
}

interface Trial {
    readonly id: string;
    readonly source: string;
    readonly audio: string;
    readonly printsFrom: string;
    readonly lines: readonly VoicedLine[];
    readonly groups: readonly GroupVoice[];
    readonly candidates: readonly GroupCandidate[];
    readonly prints: ReadonlyMap<string, ReadonlyArray<Span & { vector: number[] }>>;
    readonly cohort: number[][];
    readonly reference: readonly SpeakerTurn[];
    /** The person of this meeting whose prints were held back: nobody can name them, and no name for them is right. */
    readonly withoutPrints?: string;
}

/** A line of the room microphone as the engine sees it; with `grouped`, it carries its voice group. */
function voiceLinesOf(lines: readonly VoicedLine[], audio: string, model: string, grouped = false): VoiceLine[] {
    return lines.flatMap((line): VoiceLine[] =>
        line.vector
            ? [
                  {
                      index: line.index,
                      seat: "mic",
                      track: "source-mic",
                      fromSec: line.start,
                      toSec: line.end,
                      ...(grouped && line.group ? { group: line.group } : {}),
                      channels: [
                          {
                              quality: "ready",
                              model,
                              embedding: line.vector,
                              source: { audioPath: audio, size: 0, mtimeMs: 0 },
                              channel: 0,
                              fromSec: line.start,
                              toSec: line.end,
                              track: "raw-mic",
                          },
                      ],
                  },
              ]
            : []
    );
}

const attendedAt = (people: readonly string[]) =>
    people.map((person) => ({ person, seat: "mic" as const, fromSec: 0, toSec: Number.MAX_SAFE_INTEGER }));

/**
 * What a line shows. P6 counted every label with a person as a name; `review` marks the ones the product only shows
 * (`asApplied` counts them as guesses). A label of group naming that is a guess is a guess.
 */
function shownOf(lines: readonly VoicedLine[], labels: readonly LineLabel[]): Shown[] {
    const byIndex = new Map(labels.map((label) => [label.index, label]));
    return lines.map((line): Shown => {
        const label = byIndex.get(line.index);
        const person = label?.person;
        const review = label?.reviewOnly === true || label?.reason === "exclusion";
        return { start: line.start, end: line.end, person, kind: person ? "named" : "unknown", review };
    });
}

/** Today's naming: each line alone against the saved prints, with the gates of the shipped configuration. */
function nameToday(
    trial: Pick<Trial, "lines" | "candidates" | "audio" | "id">,
    store: VoiceStore,
    extra = {}
): Shown[] {
    const labels = nameByVoice({
        ...voiceSettings,
        store,
        lines: voiceLinesOf(trial.lines, trial.audio, store.model),
        attended: attendedAt(trial.candidates.map(({ person }) => person)),
        ...extra,
    });
    return shownOf(trial.lines, labels);
}

/**
 * The engine path for one room: `nameByVoice` with group naming. The ledger lines and the hypothesis lines that overlap
 * none of them are the meeting's lines, so each group pools about the speech it would pool in the product. The store
 * holds prints of every seat; the engine itself takes same-track prints for names and any-seat prints for guesses.
 */
function nameByEngine(input: {
    meeting: string;
    placed: readonly VoicedLine[];
    others: readonly VoicedLine[];
    store: VoiceStore;
    sources: ReadonlyMap<VoicePrint, SampleSource>;
    people: readonly string[];
    cohort: number[][];
}): Shown[] {
    const free = input.others.filter((other) =>
        input.placed.every((line) => line.end <= other.start || line.start >= other.end)
    );
    const lines = [
        ...input.placed,
        ...free.map((line, i): VoicedLine => ({ ...line, index: input.placed.length + i })),
    ];
    const labels = nameByVoice({
        ...voiceSettings,
        store: input.store,
        lines: voiceLinesOf(lines, input.meeting, input.store.model, true),
        attended: attendedAt(input.people),
        meeting: input.meeting,
        sources: input.sources,
        naming: "group",
    });
    return asApplied(shownOf(input.placed, labels));
}

function nameByGroups(trial: Pick<Trial, "lines" | "groups" | "candidates" | "cohort">, rule: GroupNamingRule) {
    const names = nameGroupsWith({ groups: trial.groups, candidates: trial.candidates, cohort: trial.cohort }, rule);
    const lines = nameGroupLines({
        names,
        rule,
        candidates: trial.candidates,
        lines: trial.lines.map((line) => ({ line: line.index, group: line.group, vector: line.vector })),
    });
    const byLine = new Map(lines.map((line) => [line.line, line]));
    const shown = trial.lines.map((line): Shown => {
        const name = byLine.get(line.index);
        return { start: line.start, end: line.end, person: name?.person, kind: name?.outcome ?? "unknown" };
    });
    return { names, lines, shown };
}

function printsStore(prints: Trial["prints"], meeting: string): VoiceStore {
    const people: VoiceStore["people"] = Object.create(null);
    for (const [person, own] of prints) {
        people[person] = {
            samples: own.map(
                (print): VoicePrint => ({
                    meeting,
                    sourceSha: "benchmark",
                    seat: "mic",
                    track: "source-mic",
                    fromSec: print.start,
                    toSec: print.end,
                    embedding: print.vector,
                    confirmedAt: "benchmark",
                })
            ),
        };
    }
    return { version: 1, model: Voices.model || "benchmark", people };
}

function amiItems(): string[] {
    const audio = join(bench, "corpora", "ami-sdm", "audio");
    return readdirSync(audio)
        .filter((name) => name.endsWith(".wav"))
        .map((name) => name.slice(0, -4))
        .filter((item) => turnsOf("ami-sdm", "reference", item))
        .sort();
}

const seriesOf = (item: string) => item.slice(0, -1);

/** The prints of every reference speaker of every meeting, and one cohort vector for each of them. */
function amiReferences(items: readonly string[]) {
    const byItem = new Map<string, { turns: SpeakerTurn[]; prints: ReturnType<typeof referencePrints> }>();
    for (const item of items) {
        const turns = turnsOf("ami-sdm", "reference", item)!;
        byItem.set(item, { turns, prints: referencePrints(groupedVoices(voicesOf("ami-sdm", item), turns)) });
    }
    return byItem;
}

function amiTrials(sources: readonly string[], wanted: (series: string) => boolean): Trial[] {
    const items = amiItems();
    const references = amiReferences(items);
    const trials: Trial[] = [];
    for (const test of items.filter((item) => wanted(seriesOf(item)))) {
        // People of the other series, one vector for each person and meeting: nobody of this room is among them.
        const cohort = items
            .filter((item) => seriesOf(item) !== seriesOf(test))
            .flatMap((item) =>
                [...references.get(item)!.prints.values()].flatMap((own) => {
                    const pooled = poolVoice(own.map((print) => ({ vector: print.vector, seconds: 1 })));
                    return pooled ? [pooled.vector] : [];
                })
            );
        const reference = references.get(test)!.turns;
        const attended = [...new Set(reference.map((turn) => turn.speaker))];
        for (const source of sources) {
            const turns = turnsOf("ami-sdm", source, test);
            if (!turns) {
                continue;
            }

            const grouped = groupedVoices(voicesOf("ami-sdm", test), turns);
            for (const enrol of items.filter((item) => item !== test && seriesOf(item) === seriesOf(test))) {
                const prints = references.get(enrol)!.prints;
                const id = `${enrol}>${test}`;
                const sampled = attended.filter((person) => prints.has(person));
                // The second trial of each pair holds back one person, a different one from pair to pair.
                const held = sampled[[...id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % sampled.length];
                for (const withoutPrints of [undefined, held]) {
                    const known = sampled.filter((person) => person !== withoutPrints);
                    trials.push({
                        id,
                        source,
                        audio: test,
                        printsFrom: enrol,
                        lines: grouped.lines,
                        groups: grouped.groups,
                        candidates: attended.map((person) => ({
                            person,
                            prints: known.includes(person) ? prints.get(person)!.map((print) => print.vector) : [],
                        })),
                        prints: new Map(known.map((person) => [person, prints.get(person)!])),
                        cohort,
                        reference,
                        withoutPrints,
                    });
                }
            }
        }
    }
    saveVoices();
    return trials;
}

/** The reference speaker with most of the speech of each line and of each group. */
function ownersOf(trial: Pick<Trial, "lines" | "reference">) {
    const reference = [...trial.reference].sort((a, b) => a.start - b.start);
    const longest = Math.max(0, ...reference.map((turn) => turn.end - turn.start));
    const lines = new Map<number, string>();
    const perGroup = new Map<string, Map<string, number>>();
    for (const line of trial.lines) {
        let low = 0;
        let high = reference.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (reference[middle]!.start < line.start - longest) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        const over = new Map<string, number>();
        for (let i = low; i < reference.length && reference[i]!.start < line.end; i++) {
            const seconds = Math.min(reference[i]!.end, line.end) - Math.max(reference[i]!.start, line.start);
            if (seconds > 0) {
                over.set(reference[i]!.speaker, (over.get(reference[i]!.speaker) ?? 0) + seconds);
            }
        }
        const top = [...over].sort((a, b) => b[1] - a[1])[0];
        if (top) {
            lines.set(line.index, top[0]);
            const mine = perGroup.get(line.group) ?? new Map<string, number>();
            mine.set(top[0], (mine.get(top[0]) ?? 0) + top[1]);
            perGroup.set(line.group, mine);
        }
    }
    const groups = new Map([...perGroup].map(([group, mine]) => [group, [...mine].sort((a, b) => b[1] - a[1])[0]![0]]));
    return { lines, groups };
}

/** How often a stated confidence was right, in five bands. */
function printBands(rows: ReadonlyArray<{ confidence: number; right: boolean }>): void {
    for (let band = 0; band < 5; band++) {
        const inBand = rows.filter(
            (row) => row.confidence >= band / 5 && (band === 4 || row.confidence < (band + 1) / 5)
        );
        out.println(
            `  stated ${band * 20} to ${band * 20 + 20} %: ${inBand.length} groups, ` +
                `${share(inBand.filter((row) => row.right).length, inBand.length)} right`
        );
    }
}

const share = (part: number, whole: number) => (whole > 0 ? `${((100 * part) / whole).toFixed(1)} %` : "n/a");

function tallyText(tally: Tally, unit: string): string {
    const whole = Object.values(tally).reduce((sum, value) => sum + value, 0);
    return (
        `right ${share(tally.right, whole)}, wrong ${share(tally.wrong, whole)}, ` +
        `guess right ${share(tally.guessRight, whole)}, guess wrong ${share(tally.guessWrong, whole)}, ` +
        `unknown ${share(tally.unknown, whole)}, no group over it ${share(tally.uncovered, whole)} ` +
        `(of ${unit === "s" ? `${Math.round(whole)} s` : `${whole} ${unit}`})`
    );
}

function ruleFromArgs(): GroupNamingRule {
    return args.rule ? { ...groupNaming, ...readJson<Partial<GroupNamingRule>>(args.rule) } : groupNaming;
}

function scoreAmi(): void {
    const sources = (args.groups ?? DEFAULT_AMI_GROUPS).split(",");
    const wanted =
        args.series === "all"
            ? () => true
            : args.series === "tune"
              ? (series: string) => !REPORT_SERIES.includes(series)
              : (series: string) => REPORT_SERIES.includes(series);
    const rule = ruleFromArgs();
    const trials = amiTrials(sources, wanted);
    const rows: unknown[] = [];
    out.println(`AMI SDM, series ${args.series}, ${new Set(trials.map((trial) => trial.id)).size} pairs of meetings`);
    for (const open of [false, true]) {
        out.println(open ? "One person of each meeting has no prints:" : "Every person has prints:");
        for (const source of sources) {
            const own = trials.filter(
                (trial) => trial.source === source && (trial.withoutPrints !== undefined) === open
            );
            if (!own.length) {
                out.println(`  ${source}: no groups found`);
                continue;
            }

            const today = emptyTally();
            const todayApplied = emptyTally();
            const groups = emptyTally();
            const strangerToday = emptyTally();
            const strangerTodayApplied = emptyTally();
            const strangerGroups = emptyTally();
            const counts = {
                groups: 0,
                named: 0,
                guess: 0,
                unknown: 0,
                people: 0,
                elimination: 0,
                eliminationRight: 0,
            };
            const stated: Array<{ confidence: number; right: boolean }> = [];
            for (const trial of own) {
                const alone = nameToday(trial, printsStore(trial.prints, trial.printsFrom));
                const named = nameByGroups(trial, rule);
                addTally(today, speechTally(trial.reference, alone));
                addTally(todayApplied, speechTally(trial.reference, asApplied(alone)));
                addTally(groups, speechTally(trial.reference, named.shown));
                const stranger = trial.reference.filter((turn) => turn.speaker === trial.withoutPrints);
                addTally(strangerToday, speechTally(stranger, alone));
                addTally(strangerTodayApplied, speechTally(stranger, asApplied(alone)));
                addTally(strangerGroups, speechTally(stranger, named.shown));
                counts.groups += named.names.length;
                counts.people += trial.candidates.length;
                const owners = ownersOf(trial).groups;
                for (const name of named.names) {
                    counts[name.outcome]++;
                    const truth = owners.get(name.group);
                    if (name.basis === "elimination") {
                        counts.elimination++;
                        counts.eliminationRight += truth === name.person ? 1 : 0;
                    }

                    if (name.person && truth && name.basis === undefined) {
                        stated.push({ confidence: name.confidence, right: name.person === truth });
                    }
                }
            }
            out.println(`  ${source}, each line alone (today): ${tallyText(today, "s")}`);
            out.println(`  ${source}, today, review-only names as guesses: ${tallyText(todayApplied, "s")}`);
            out.println(`  ${source}, whole groups: ${tallyText(groups, "s")}`);
            if (open) {
                out.println(
                    `  ${source}, the speech of the person without prints, today: ${tallyText(strangerToday, "s")}`
                );
                out.println(
                    `  ${source}, the speech of the person without prints, today, review-only names as guesses: ` +
                        tallyText(strangerTodayApplied, "s")
                );
                out.println(
                    `  ${source}, the speech of the person without prints, groups: ${tallyText(strangerGroups, "s")}`
                );
            }
            out.println(
                `  ${source}: ${(counts.groups / own.length).toFixed(1)} groups for ` +
                    `${(counts.people / own.length).toFixed(1)} people per meeting; ` +
                    `groups named ${counts.named}, guessed ${counts.guess}, unknown ${counts.unknown}; ` +
                    `guessed by elimination ${counts.elimination}, ${counts.eliminationRight} of them right`
            );
            out.println(`  ${source}, the stated confidence of the named and guessed groups:`);
            printBands(stated);
            rows.push({
                source,
                open,
                pairs: own.length,
                today,
                todayApplied,
                groups,
                strangerToday,
                strangerTodayApplied,
                strangerGroups,
                counts,
            });
        }
    }

    if (args.out) {
        writeFileSync(args.out, SafeJSON.stringify({ corpus: "ami-sdm", series: args.series, rule, rows }, null, 2));
    }
}

interface OwnLine {
    readonly line: number;
    readonly person: string;
    readonly truth: PersonTruth;
    readonly span: Span;
}

/** The ledger lines on the room microphone: the side the ledger knows, or the measured share of `lines.json`. */
function ownRoomLines(meeting: string, ledger: TruthLedger): OwnLine[] {
    const listed = join(bench, "own", meeting, "lines.json");
    const measured = existsSync(listed)
        ? new Set(readJson<{ lines: Array<{ line: number }> }>(listed).lines.map((line) => line.line))
        : new Set<number>();
    const truth = truthOf(ledger, meeting);
    const seen = new Set<number>();
    return ledger.lines.flatMap((row) => {
        const known = truth.get(row.line);
        if (
            row.meeting !== meeting ||
            !known ||
            seen.has(row.line) ||
            !(row.side === "room" || measured.has(row.line))
        ) {
            return [];
        }

        seen.add(row.line);
        return [{ line: row.line, person: known.person, truth: known, span: { start: row.fromSec, end: row.toSec } }];
    });
}

type ByTruth = Record<TruthPart, Tally>;

function tallyByTruth(lines: readonly OwnLine[], shown: readonly Shown[]): ByTruth {
    const of = (part: TruthPart) => {
        const kept = lines.flatMap((line, i) => (inPart(line.truth, part) ? [i] : []));
        return lineTally(
            kept.map((i) => lines[i]!),
            kept.map((i) => shown[i]!)
        );
    };
    return { ear: of("ear"), record: of("record"), "one-line": of("one-line") };
}

function printByTruth(title: string, tally: ByTruth): void {
    for (const part of TRUTH_PARTS) {
        out.println(`  ${title} [${part}]: ${tallyText(tally[part], "lines")}`);
    }
}

function lineTally(lines: readonly OwnLine[], shown: readonly Shown[]): Tally {
    const tally = emptyTally();
    lines.forEach((line, i) => {
        const name = shown[i]!;
        if (!name.person || name.kind === "unknown") {
            tally.unknown++;
            return;
        }

        const right = sameName(name.person, line.person);
        tally[name.kind === "named" ? (right ? "right" : "wrong") : right ? "guessRight" : "guessWrong"]++;
    });
    return tally;
}

/** One vector for each speaker and meeting of the public corpus: a cohort that holds nobody of the owner's rooms. */
function amiCohort(): number[][] {
    return [...amiReferences(amiItems()).values()].flatMap(({ prints }) =>
        [...prints.values()].flatMap((own) => {
            const pooled = poolVoice(own.map((print) => ({ vector: print.vector, seconds: 1 })));
            return pooled ? [pooled.vector] : [];
        })
    );
}

function scoreOwn(): void {
    const sources = (args.groups ?? DEFAULT_OWN_GROUPS).split(",");
    const rule = ruleFromArgs();
    const ledger = readJson<TruthLedger>(join(bench, "truth", "ledger.json"));
    const library = readVoiceLibrary().library;
    const without = new Set(args.without ? readJson<Array<{ id: string }>>(args.without).map((row) => row.id) : []);
    const public_ = args.cohort === "library+ami" ? amiCohort() : [];
    const meetings = readdirSync(join(bench, "own")).filter((id) => existsSync(join(bench, "own", id, "mic.wav")));
    const totals = new Map<string, ByTruth>();
    const add = (key: string, tally: ByTruth) => {
        const held = totals.get(key) ?? { ear: emptyTally(), record: emptyTally(), "one-line": emptyTally() };
        for (const part of TRUTH_PARTS) {
            addTally(held[part], tally[part]);
        }

        totals.set(key, held);
    };
    out.println(
        `Own room lines, library ${args.library}, prints ${args.prints}, cohort ${args.cohort}; ` +
            `library model ${library.model.slice(0, 20)}, ${library.samples.length} samples`
    );
    if (library.model !== Voices.model) {
        throw new Error("The voice library was built with another model than the one installed");
    }

    let number = 0;
    for (const meeting of meetings) {
        const room = ownRoomLines(meeting, ledger);
        if (!room.length) {
            continue;
        }

        number++;
        const voices = voicesOf("own", meeting);
        const people: string[] = [];
        for (const row of ledger.lines) {
            if (
                row.meeting === meeting &&
                row.person !== SEVERAL &&
                row.person !== SOMEONE_ELSE &&
                !people.some((person) => sameName(person, row.person))
            ) {
                people.push(row.person);
            }
        }
        const kept = library.samples.filter(
            (sample) =>
                !without.has(sample.id) &&
                (args.library !== "cold" || (sample.source.rootMeeting !== meeting && sample.meeting !== meeting))
        );
        const usable = (sample: Pick<VoicePrint, "seat" | "track">) =>
            args.prints === "any-seat" || (sample.seat === "mic" && sample.track === "source-mic");
        const store: VoiceStore = { version: 1, model: library.model, people: Object.create(null) };
        const sourcesOf = new Map<VoicePrint, SampleSource>();
        for (const sample of kept) {
            const person = people.find((name) => sameName(name, sample.owner.name));
            if (person) {
                store.people[person] ??= { samples: [] };
                store.people[person].samples.push(sample);
                sourcesOf.set(sample, sample.source);
            }
        }
        const candidates = people.map((person) => ({
            person,
            prints: (store.people[person]?.samples ?? []).filter(usable).map((sample) => sample.embedding),
        }));
        const others = new Map<string, number[][]>();
        for (const sample of kept) {
            if (usable(sample) && !people.some((name) => sameName(name, sample.owner.name))) {
                others.set(sample.owner.name, [...(others.get(sample.owner.name) ?? []), sample.embedding]);
            }
        }
        const cohort = [
            ...[...others.values()].flatMap((own) => {
                const pooled = poolVoice(own.map((vector) => ({ vector, seconds: 1 })));
                return pooled ? [pooled.vector] : [];
            }),
            ...public_,
        ];
        const lines = room.map(
            (line, index): VoicedLine => ({
                ...line.span,
                index,
                group: "",
                vector:
                    line.span.end - line.span.start >= LINE_MIN_SEC && line.span.end - line.span.start <= LINE_MAX_SEC
                        ? voices.vector(line.span)
                        : undefined,
            })
        );
        const alone = nameToday({ id: meeting, audio: meeting, lines, candidates }, store, {
            meeting,
            sources: sourcesOf,
        });
        const today = tallyByTruth(room, alone);
        add("today", today);
        const todayApplied = tallyByTruth(room, asApplied(alone));
        add("today, review-only names as guesses", todayApplied);
        const sampled = candidates.filter((candidate) => candidate.prints.length).length;
        out.println(
            `meeting ${number}: ${room.length} room lines of ${new Set(room.map((line) => line.person)).size} people, ` +
                `${people.length} people in the ledger, ${sampled} with usable prints, cohort ${cohort.length}`
        );
        printByTruth("each line alone (today)", today);
        printByTruth("today, review-only names as guesses", todayApplied);
        for (const source of sources) {
            const turns = turnsOf("own", source, meeting);
            if (!turns) {
                out.println(`  ${source}: no groups found`);
                continue;
            }

            const grouped = groupedVoices(voices, turns);
            // A ledger line belongs to the group that speaks over most of it.
            const placed = lines.map((line): VoicedLine => {
                const over = new Map<string, number>();
                for (const turn of turns) {
                    const seconds = Math.min(turn.end, line.end) - Math.max(turn.start, line.start);
                    if (seconds > 0) {
                        over.set(turn.speaker, (over.get(turn.speaker) ?? 0) + seconds);
                    }
                }
                const best = [...over].sort((a, b) => b[1] - a[1])[0];
                return { ...line, group: best?.[0] ?? "" };
            });
            const named = nameByGroups({ lines: placed, groups: grouped.groups, candidates, cohort }, rule);
            const tally = tallyByTruth(room, named.shown);
            add(source, tally);
            const byEngine = nameByEngine({
                meeting,
                placed,
                others: grouped.lines,
                store,
                sources: sourcesOf,
                people,
                cohort,
            });
            const engine = tallyByTruth(room, byEngine);
            add(`${source}, engine`, engine);
            const outcomes = { named: 0, guess: 0, unknown: 0 };
            for (const name of named.names) {
                outcomes[name.outcome]++;
            }
            printByTruth(`${source}, whole groups`, tally);
            out.println(
                `    ${grouped.groups.length} groups (named ${outcomes.named}, guessed ${outcomes.guess}, ` +
                    `unknown ${outcomes.unknown})`
            );
            printByTruth(
                `${source}, engine (nameByVoice with group naming, same-track names, any-seat guesses)`,
                engine
            );
            if (args.detail) {
                // People appear as numbers, so the output can be pasted into a note.
                const alias = (person: string | undefined) =>
                    person ? `person ${people.findIndex((name) => sameName(name, person)) + 1}` : "nobody";
                const open = { ...rule, floor: -1e9 };
                for (const name of named.names) {
                    const inside = room.filter((_, i) => placed[i]!.group === name.group);
                    if (!inside.length) {
                        continue;
                    }

                    const truth = new Map<string, number>();
                    for (const line of inside) {
                        const key = `${line.truth.kind} ${alias(line.person)}`;
                        truth.set(key, (truth.get(key) ?? 0) + 1);
                    }
                    const voice = grouped.groups.find((group) => group.group === name.group)!;
                    // Each person alone against the group, so the line shows every score and not only the match.
                    const scores = candidates
                        .flatMap((candidate) => {
                            const [alone] = nameGroupsWith({ groups: [voice], candidates: [candidate], cohort }, open);
                            return alone?.person
                                ? [{ person: alone.person, score: alone.normalised, cosine: alone.cosine }]
                                : [];
                        })
                        .sort((a, b) => b.score - a.score);
                    out.println(
                        `    group with ${Math.round(voice.seconds)} s: ${name.outcome} ${alias(name.person)}, ` +
                            `confidence ${Math.round(100 * name.confidence)} %; standardised score (cosine): ` +
                            `${scores.map((one) => `${alias(one.person)} ${one.score.toFixed(1)} (${one.cosine.toFixed(2)})`).join(", ") || "no prints"}; truth lines: ` +
                            [...truth].map(([person, count]) => `${person} ${count}`).join(", ")
                    );
                    const shown = new Map<string, number>();
                    room.forEach((_, i) => {
                        if (placed[i]!.group === name.group) {
                            const key = `${byEngine[i]!.kind} ${alias(byEngine[i]!.person)}`;
                            shown.set(key, (shown.get(key) ?? 0) + 1);
                        }
                    });
                    out.println(
                        `      engine on its lines: ${[...shown].map(([key, count]) => `${key} ${count}`).join(", ")}`
                    );
                }
            }
        }
    }
    saveVoices();
    out.println("All meetings:");
    for (const [key, tally] of totals) {
        const label = key === "today" ? "each line alone (today)" : key.includes(",") ? key : `${key}, whole groups`;
        printByTruth(label, tally);
    }

    if (args.out) {
        writeFileSync(args.out, SafeJSON.stringify({ ...args, rule, totals: Object.fromEntries(totals) }, null, 2));
    }
}

/** Fills the vector cache. Shards split the audio files, so several processes never write one cache file. */
function embed(): void {
    const [index, of] = args.shard.split("/").map(Number);
    const own = args.corpus === "own";
    const sources = (args.groups ?? (own ? DEFAULT_OWN_GROUPS : DEFAULT_AMI_GROUPS)).split(",");
    const items = own
        ? readdirSync(join(bench, "own")).filter((id) => existsSync(join(bench, "own", id, "mic.wav")))
        : amiItems();
    const ledger = own ? readJson<TruthLedger>(join(bench, "truth", "ledger.json")) : undefined;
    for (const [at, item] of items.entries()) {
        if (at % of! !== index) {
            continue;
        }

        const voices = voicesOf(args.corpus, item);
        if (ledger) {
            const room = ownRoomLines(item, ledger);
            if (!room.length) {
                continue;
            }

            for (const line of room) {
                if (line.span.end - line.span.start >= LINE_MIN_SEC) {
                    voices.vector(line.span);
                }
            }
        }
        for (const source of own ? sources : ["reference", ...sources]) {
            const turns = turnsOf(args.corpus, source, item);
            if (turns) {
                groupedVoices(voices, turns);
            }
        }
        const added = voices.save();
        out.println(`${own ? `own file ${at + 1}` : item}: ${added} new vectors`);
    }
}

/** A plain logistic fit by gradient steps; three weights need no library. */
function fitConfidence(rows: ReadonlyArray<{ normalised: number; lead: number; right: boolean; weight: number }>) {
    let [bias, score, lead] = [0, 0, 0];
    const total = rows.reduce((sum, row) => sum + row.weight, 0);
    for (let step = 0; step < 20000; step++) {
        let [gradBias, gradScore, gradLead] = [0, 0, 0];
        for (const row of rows) {
            const lean = Math.max(-5, Math.min(5, row.lead));
            const error = 1 / (1 + Math.exp(-(bias + score * row.normalised + lead * lean))) - (row.right ? 1 : 0);
            gradBias += error * row.weight;
            gradScore += error * row.normalised * row.weight;
            gradLead += error * lean * row.weight;
        }
        bias -= (0.05 * gradBias) / total;
        score -= (0.05 * gradScore) / total;
        lead -= (0.05 * gradLead) / total;
    }
    return { bias, score, lead };
}

function tune(): void {
    const sources = (args.groups ?? "reference,fluid-default,recording,sherpa2-default").split(",");
    const trials = amiTrials(sources, (series) => !REPORT_SERIES.includes(series));
    out.println(
        `Tuning on ${new Set(trials.map((trial) => trial.id)).size} pairs of meetings ` +
            `(series ${[...new Set(trials.map((trial) => seriesOf(trial.audio)))].join(", ")}), groups ${sources.join(", ")}`
    );
    // The cosine of two different people, for the fallback without a cohort.
    const strangers: number[] = [];
    for (const trial of trials.filter((one) => one.source === "reference")) {
        for (const group of trial.groups) {
            for (const candidate of trial.candidates) {
                const pooled = poolVoice(candidate.prints.map((vector) => ({ vector, seconds: 1 })));
                if (pooled && candidate.person !== group.group) {
                    strangers.push(group.vector.reduce((sum, value, i) => sum + value * pooled.vector[i]!, 0));
                }
            }
        }
    }
    const mean = strangers.reduce((sum, value) => sum + value, 0) / strangers.length;
    const spread = Math.sqrt(strangers.reduce((sum, value) => sum + (value - mean) ** 2, 0) / strangers.length);
    out.println(
        `cosine of two different people: mean ${mean.toFixed(3)}, spread ${spread.toFixed(3)} (${strangers.length} pairs)`
    );

    const scoreRule = (rule: GroupNamingRule) => {
        const perSource = sources.map((source) => {
            const tally = emptyTally();
            for (const trial of trials.filter((one) => one.source === source)) {
                addTally(tally, speechTally(trial.reference, nameByGroups(trial, rule).shown));
            }
            const whole = Object.values(tally).reduce((sum, value) => sum + value, 0);
            return { source, right: tally.right / whole, wrong: tally.wrong / whole, tally };
        });
        const value = perSource.reduce((sum, one) => sum + one.right - 5 * one.wrong, 0) / perSource.length;
        return { value, perSource };
    };
    let best = { rule: groupNaming, ...scoreRule(groupNaming) };
    out.println(`shipped rule: value ${best.value.toFixed(4)}`);
    const consider = (rule: GroupNamingRule) => {
        const scored = scoreRule(rule);
        if (scored.value > best.value + 1e-9) {
            best = { rule, ...scored };
        }
    };
    for (const topCohort of [20, 300]) {
        for (const nameFloor of [3, 4, 4.5, 5, 5.5, 6]) {
            for (const clearLead of [1, 2, 3, 4]) {
                consider({ ...groupNaming, topCohort, nameFloor, clearLead });
            }
        }
    }
    for (const dissentLead of [0, 0.02, 0.05, 0.1, 0.2]) {
        for (const minSeconds of [2, 4, 8]) {
            consider({ ...best.rule, dissentLead, minSeconds });
        }
    }
    const { topCohort, nameFloor, clearLead, dissentLead, minSeconds } = best.rule;
    out.println(
        `best: topCohort ${topCohort}, nameFloor ${nameFloor}, clearLead ${clearLead}, dissentLead ${dissentLead}, ` +
            `minSeconds ${minSeconds}, value ${best.value.toFixed(4)}`
    );
    for (const one of best.perSource) {
        out.println(`  ${one.source}: ${tallyText(one.tally, "s")}`);
    }
    for (const prior of [true, false]) {
        const rule = { ...best.rule, minCohort: prior ? 1e9 : best.rule.minCohort, prior: { mean, spread } };
        const scored = scoreRule(rule);
        out.println(`${prior ? "without a cohort (prior only)" : "with the cohort"}: value ${scored.value.toFixed(4)}`);
        for (const one of scored.perSource) {
            out.println(`  ${one.source}: ${tallyText(one.tally, "s")}`);
        }
    }

    // The fit sees every group with its best person, also the ones under the floor, so it covers the whole range.
    const rows: Array<{ normalised: number; lead: number; right: boolean; weight: number }> = [];
    const dissent = new Map<number, { right: number; flaggedRight: number; wrong: number; flaggedWrong: number }>();
    for (const trial of trials) {
        const named = nameByGroups(trial, { ...best.rule, dissentLead: 9 });
        const owners = ownersOf(trial);
        const lineOwner = owners.lines;
        const voiceOf = new Map(trial.groups.map((group) => [group.group, group]));
        const input = { groups: trial.groups, candidates: trial.candidates, cohort: trial.cohort };
        for (const name of nameGroupsWith(input, { ...best.rule, floor: -1e9 })) {
            const truth = owners.groups.get(name.group);
            if (name.person && truth) {
                rows.push({
                    normalised: name.normalised,
                    lead: name.lead,
                    right: name.person === truth,
                    weight: Math.sqrt(voiceOf.get(name.group)?.seconds ?? 1),
                });
            }
        }
        const enrolled = trial.candidates.flatMap((candidate) => {
            const pooled = poolVoice(candidate.prints.map((vector) => ({ vector, seconds: 1 })));
            return pooled ? [{ person: candidate.person, vector: pooled.vector }] : [];
        });
        for (const line of named.lines) {
            const vector = trial.lines[line.line]?.vector;
            const truth = lineOwner.get(line.line);
            const held = enrolled.find((one) => one.person === line.person);
            if (!vector || !truth || !held || !line.person) {
                continue;
            }

            const length = Math.hypot(...vector);
            const cosine = (other: number[]) => other.reduce((sum, value, i) => sum + value * vector[i]!, 0) / length;
            const lead =
                Math.max(...enrolled.filter((one) => one !== held).map((one) => cosine(one.vector))) -
                cosine(held.vector);
            for (const gate of [0, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3]) {
                const row = dissent.get(gate) ?? { right: 0, flaggedRight: 0, wrong: 0, flaggedWrong: 0 };
                const right = line.person === truth;
                row[right ? "right" : "wrong"]++;
                if (lead >= gate) {
                    row[right ? "flaggedRight" : "flaggedWrong"]++;
                }
                dissent.set(gate, row);
            }
        }
    }
    const fit = fitConfidence(rows);
    out.println(
        `confidence fit on ${rows.length} groups (${share(rows.filter((row) => row.right).length, rows.length)} right): ` +
            `bias ${fit.bias.toFixed(3)}, score ${fit.score.toFixed(3)}, lead ${fit.lead.toFixed(3)}`
    );
    const stated = (row: (typeof rows)[number]) =>
        1 / (1 + Math.exp(-(fit.bias + fit.score * row.normalised + fit.lead * Math.max(-5, Math.min(5, row.lead)))));
    printBands(rows.map((row) => ({ confidence: stated(row), right: row.right })));
    for (const [gate, row] of dissent) {
        out.println(
            `dissent lead ${gate}: flags ${share(row.flaggedWrong, row.wrong)} of the wrongly named lines ` +
                `and ${share(row.flaggedRight, row.right)} of the rightly named lines (${row.wrong} wrong, ${row.right} right)`
        );
    }
}

/**
 * The rule for attendees without prints (`substantialSeconds`), on the tuning trials that hold one person back; a
 * trial where everybody has prints never meets it. `off` is the rule of P6.
 */
function tuneStrangers(): void {
    const sources = (args.groups ?? "reference,sherpa2-count,fluid-default").split(",");
    const trials = amiTrials(sources, (series) => !REPORT_SERIES.includes(series)).filter(
        (trial) => trial.withoutPrints !== undefined
    );
    out.println(`Rules for a person without prints, ${trials.length} tuning trials, groups ${sources.join(", ")}`);
    const text = (value: number) => (value >= 1e9 ? "off" : String(value));
    for (const substantialSeconds of [8, 30, 45, 60, 90, 120, 180, 1e9]) {
        const rule = { ...groupNaming, substantialSeconds };
        for (const source of sources) {
            const all = emptyTally();
            const stranger = emptyTally();
            const elimination = { right: 0, all: 0 };
            for (const trial of trials.filter((one) => one.source === source)) {
                const named = nameByGroups(trial, rule);
                addTally(all, speechTally(trial.reference, named.shown));
                const theirs = trial.reference.filter((turn) => turn.speaker === trial.withoutPrints);
                addTally(stranger, speechTally(theirs, named.shown));
                const owners = ownersOf(trial).groups;
                for (const name of named.names.filter((one) => one.basis === "elimination")) {
                    elimination.all++;
                    elimination.right += owners.get(name.group) === name.person ? 1 : 0;
                }
            }
            const whole = Object.values(all).reduce((sum, value) => sum + value, 0);
            const theirs = Object.values(stranger).reduce((sum, value) => sum + value, 0);
            out.println(
                `substantial ${text(substantialSeconds)} s, ${source}: ` +
                    `right ${share(all.right, whole)}, wrong ${share(all.wrong, whole)}, ` +
                    `guess right ${share(all.guessRight, whole)}, guess wrong ${share(all.guessWrong, whole)}; ` +
                    `that person: wrong ${share(stranger.wrong, theirs)}, guess right ${share(stranger.guessRight, theirs)}, ` +
                    `guess wrong ${share(stranger.guessWrong, theirs)}; by elimination ${elimination.right} of ${elimination.all} right`
            );
        }
    }
    saveVoices();
}

async function main(): Promise<void> {
    await prepareVoiceModel();
    Voices.model = localVoiceBackend().model;
    if (statSync(bench).isDirectory() && command === "embed") {
        embed();
    } else if (command === "score") {
        if (args.corpus === "own") {
            scoreOwn();
        } else {
            scoreAmi();
        }
    } else if (command === "tune") {
        tune();
    } else if (command === "tune-strangers") {
        tuneStrangers();
    } else {
        throw new Error("Usage: naming.ts embed|score|tune|tune-strangers (see the head of the file)");
    }
}

await main();
