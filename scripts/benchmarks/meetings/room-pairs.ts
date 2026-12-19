/**
 * Room pairs: can a voice embedding per line tell apart people who share one room microphone better than the
 * recording diarizer? Scored on every pair of room lines a person decided (the truth of `truth.ts`).
 *
 * A line is a room line when the calibrated physical channels put it on the microphone side: the raw measured
 * microphone share is at least the by-channel room cutoff (0.85) and echo removal does not change its side. The
 * provider's capture tags never decide the side.
 *
 * It only runs on a scratch home: GENESIS_TOOLS_HOME must be set and must not be the user's home. Three phases, so
 * each slow part runs in its own process (its runtime and peak memory are its own):
 *
 *   bun scripts/benchmarks/meetings/room-pairs.ts prepare --cache <dir> [--room-min 0.85]
 *   bun scripts/benchmarks/meetings/room-pairs.ts measure --cache <dir> --meeting <id> --part <embed|recording|constrained|windowed>
 *   bun scripts/benchmarks/meetings/room-pairs.ts score --cache <dir> --out <file.json> [--control <YYYY-MM-DD>]
 *
 * The cache holds anonymous people (P1, P2 per meeting), anonymous labels, sample spans and pairwise scores. It never
 * holds a name, transcript text or a voice embedding.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EMBEDDING_MODEL, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { diarizers } from "../../../src/meetings/lib/engine/diarization/registry";
import { dot, unit } from "../../../src/meetings/lib/engine/embedding/vectors";
import { encodings, weSpeakerFile } from "../../../src/meetings/lib/engine/embedding/WindowEncoding";
import { decodeTrack } from "../../../src/meetings/lib/engine/input/RecordingInputs";
import { VerifiedPcm } from "../../../src/meetings/lib/engine/signal/VerifiedPcm";
import { cluster, coverOf, pairwiseF1 } from "./diar/lines";
import {
    type Excluded,
    MIN_LINES,
    MIN_PEOPLE,
    type Piece,
    type Prepared,
    type RoomLine,
    requireScratchHome,
    selectRoomMeetings,
} from "./diar/own";

const MIN_SPEECH_SEC = 1;
const RATE = 16000;
const CUT_SAMPLES = 4 * RATE;
const FIXED_CUTOFF = 0.5;
const WINDOW_SAMPLES = 300 * RATE;
const DIARIZER_PARTS = ["recording", "constrained", "windowed"] as const;
const PARTS = ["embed", ...DIARIZER_PARTS] as const;
type Part = (typeof PARTS)[number];

const [phase, ...rest] = process.argv.slice(2);
const args = parseArgs({
    args: rest,
    options: {
        cache: { type: "string" },
        meeting: { type: "string" },
        part: { type: "string" },
        out: { type: "string" },
        control: { type: "string", default: "2026-11-24" },
        boot: { type: "string", default: "1000" },
        "room-min": { type: "string", default: "0.85" },
    },
}).values;

/** The room cutoff on the raw microphone share; the default is the by-channel plan's (`by-channel.ts` micMin). */
const ROOM_MIN_SHARE = Number(args["room-min"]);

function cacheDir(): string {
    if (!args.cache) {
        throw new Error("--cache <dir> is required");
    }
    mkdirSync(args.cache, { recursive: true, mode: 0o700 });
    return args.cache;
}

function writeJson(file: string, value: unknown): void {
    writeFileSync(file, SafeJSON.stringify(value, null, 1), { mode: 0o600 });
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

async function prepare(): Promise<void> {
    requireScratchHome();
    const dir = cacheDir();
    const { meetings, excluded } = await selectRoomMeetings({ roomMinShare: ROOM_MIN_SHARE });
    for (const meeting of meetings) {
        writeJson(join(dir, `${meeting.id}.prepared.json`), meeting);
    }
    writeJson(join(dir, "manifest.json"), { meetings: meetings.map((m) => m.id), excluded });
    out.info(
        `${meetings.length} meetings kept, ${excluded.length} excluded: ${meetings.map((m) => `${m.id} ${m.lines.length}`).join("; ")}`
    );
}

interface Decoded {
    pcm: Awaited<ReturnType<typeof decodeTrack>>["pcm"];
    piece: Piece;
}

async function decodePieces(prepared: Prepared): Promise<Decoded[]> {
    const used = new Set(prepared.lines.map((line) => line.piece));
    const decoded: Decoded[] = [];
    for (const [index, piece] of prepared.pieces.entries()) {
        if (used.has(index) && piece.channel !== null) {
            decoded[index] = { pcm: (await decodeTrack(piece, "mic", piece.channel)).pcm, piece };
        }
    }
    return decoded;
}

/** Pairwise cosines of the CAM++ cuts (early, middle, late) and the WeSpeaker middle cut. No vector leaves this. */
async function measureEmbeddings(prepared: Prepared, decoded: Decoded[]) {
    const models = (["current", "wespeaker"] as const).map((id) => {
        const opened = encodings.create(id).open();
        if (opened.kind !== "ok") {
            throw new Error(`${id} encoder unavailable: ${opened.reason}`);
        }
        return { id, encoder: opened.value };
    });
    const cuts = { early: [] as Array<number[] | undefined>, middle: [], late: [], weMiddle: [] } as Record<
        "early" | "middle" | "late" | "weMiddle",
        Array<number[] | undefined>
    >;
    for (const line of prepared.lines) {
        const pcm = decoded[line.piece]!.pcm;
        const end = Math.min(line.toSample, pcm.address.toSample);
        const size = Math.min(end - line.fromSample, CUT_SAMPLES);
        const at = {
            early: line.fromSample,
            middle: Math.floor((line.fromSample + end - size) / 2),
            late: end - size,
        };
        for (const mode of ["early", "middle", "late"] as const) {
            cuts[mode].push(size > 0 ? await embed(models[0]!.encoder, pcm, at[mode], size) : undefined);
        }
        cuts.weMiddle.push(size > 0 ? await embed(models[1]!.encoder, pcm, at.middle, size) : undefined);
    }

    const matrix = (vectors: Array<number[] | undefined>) =>
        vectors.map((a) => vectors.map((b) => (a && b ? +dot(a, b).toFixed(6) : null)));
    return {
        missing: Object.fromEntries(Object.entries(cuts).map(([key, list]) => [key, list.filter((v) => !v).length])),
        cosines: Object.fromEntries(Object.entries(cuts).map(([key, list]) => [key, matrix(list)])),
    };
}

async function embed(
    encoder: { embed(samples: Float32Array): unknown },
    pcm: Decoded["pcm"],
    from: number,
    size: number
): Promise<number[] | undefined> {
    const encoded = (await encoder.embed(pcm.copySamples({ fromSample: from, toSample: from + size }))) as {
        kind: string;
        embedding?: number[];
    };
    return encoded.kind === "ok" && encoded.embedding ? unit(encoded.embedding) : undefined;
}

/** Per room line: the anonymous group covering more than half of it, and the seconds of detected speech in it. */
async function measureDiarizer(prepared: Prepared, decoded: Decoded[], id: (typeof DIARIZER_PARTS)[number]) {
    const groups: Array<string | null> = prepared.lines.map(() => null);
    const unread: number[] = [];
    const speechSec: number[] = prepared.lines.map(() => 0);
    const runs: Array<{
        piece: number;
        kind: string;
        turns: number;
        groups: number;
        reason?: string;
        windows?: number;
        failed?: Array<{ window: number; reason: string }>;
    }> = [];
    for (const [pieceIndex, one] of decoded.entries()) {
        if (!one) {
            continue;
        }
        const result = await detectPiece(
            id,
            one.pcm,
            prepared.lines.filter((line) => line.piece === pieceIndex)
        );
        if (result.kind !== "ok") {
            runs.push({ piece: pieceIndex, kind: result.kind, turns: 0, groups: 0, reason: result.reason });
            continue;
        }
        runs.push({
            piece: pieceIndex,
            kind: result.kind,
            turns: result.turns.length,
            groups: new Set(result.turns.map((turn) => turn.group)).size,
            ...(result.windows !== undefined ? { windows: result.windows, failed: result.failed } : {}),
        });
        const refused = new Set(result.failed?.map((one) => one.window));
        const named = new Map<string, string>();
        for (const [index, line] of prepared.lines.entries()) {
            if (line.piece !== pieceIndex) {
                continue;
            }
            if (refused.has(windowOf(line))) {
                unread.push(index);
                continue;
            }
            const { group: best, covered } = coverOf(
                { from: line.fromSample, to: line.toSample },
                result.turns.map((turn) => ({ from: turn.fromSample, to: turn.toSample, group: turn.group }))
            );
            speechSec[index] = covered / RATE;
            if (best) {
                if (!named.has(best)) {
                    named.set(best, `G${pieceIndex}.${named.size + 1}`);
                }
                groups[index] = named.get(best)!;
            }
        }
    }
    return { groups, speechSec, runs, unread };
}

/**
 * One diarizer over a decoded piece. The recording route takes the whole piece; the native routes (constrained,
 * windowed) refuse more than 300 s (`native-protocol.ts` sampleLimit), so they run on each 300 s window that holds a
 * room line, and a window's groups are its own: a group never links two windows.
 */
async function detectPiece(
    id: (typeof DIARIZER_PARTS)[number],
    pcm: Decoded["pcm"],
    lines: readonly RoomLine[]
): Promise<
    | {
          kind: "ok";
          turns: Array<{ fromSample: number; toSample: number; group: string }>;
          windows?: number;
          failed?: Array<{ window: number; reason: string }>;
      }
    | { kind: "unavailable" | "cancelled"; reason: string }
> {
    const models = {
        embedding: EMBEDDING_MODEL.file,
        segmentation: SEGMENTATION_MODEL.file,
        wespeaker: weSpeakerFile(),
    };
    // The native route's ceiling (SherpaDiarizer refuses a longer budget).
    const timeoutMs = 300_000;
    if (id === "recording") {
        const result = await diarizers.create(id).detect({ pcm, models, lines: [], timeoutMs });
        return "turns" in result
            ? { kind: "ok", turns: [...result.turns] }
            : { kind: result.kind === "cancelled" ? "cancelled" : "unavailable", reason: String(result.reason) };
    }
    const { fromSample: start, toSample: end } = pcm.address;
    const windows = [...new Set(lines.map((line) => windowOf(line)))].sort((a, b) => a - b);
    const turns: Array<{ fromSample: number; toSample: number; group: string }> = [];
    const failed: Array<{ window: number; reason: string }> = [];
    for (const window of windows) {
        const from = Math.max(start, window * WINDOW_SAMPLES);
        const to = Math.min(end, from + WINDOW_SAMPLES);
        const { sourceRevision, pieceId, presentationId, track, channel, decodeOrigin, sampleRate, clockMapId } =
            pcm.address;
        const part = VerifiedPcm.create(pcm.copySamples({ fromSample: from, toSample: to }), {
            sourceRevision,
            pieceId,
            presentationId,
            track,
            channel,
            decodeOrigin,
            sampleRate,
            clockMapId,
            fromSample: from,
        });
        const result = await diarizers.create(id).detect({ pcm: part, models, lines: [], timeoutMs });
        if (!("turns" in result)) {
            // One refused window leaves only its own lines unread; the method skips the pairs that touch them.
            failed.push({ window, reason: String(result.reason) });
            continue;
        }
        turns.push(...result.turns.map((turn) => ({ ...turn, group: `w${window}:${turn.group}` })));
    }
    return { kind: "ok", turns, windows: windows.length, failed };
}

/** The 300 s window of a line's midpoint on its piece's clock. */
function windowOf(line: Pick<RoomLine, "fromSample" | "toSample">): number {
    return Math.floor((line.fromSample + line.toSample) / 2 / WINDOW_SAMPLES);
}

async function measure(): Promise<void> {
    requireScratchHome();
    const dir = cacheDir();
    const part = args.part as Part;
    if (!args.meeting || !PARTS.includes(part)) {
        throw new Error(`--meeting <id> and --part <${PARTS.join("|")}> are required`);
    }
    const prepared = readJson<Prepared>(join(dir, `${args.meeting}.prepared.json`));
    const start = performance.now();
    const decoded = await decodePieces(prepared);
    const decodeMs = performance.now() - start;
    const result =
        part === "embed" ? await measureEmbeddings(prepared, decoded) : await measureDiarizer(prepared, decoded, part);
    const elapsedMs = performance.now() - start;
    writeJson(join(dir, `${args.meeting}.${part}.json`), {
        part,
        decodeMs,
        elapsedMs,
        rssMb: Math.round(process.memoryUsage().rss / 2 ** 20),
        ...result,
    });
    out.info(`${args.meeting} ${part} ${Math.round(elapsedMs)} ms`);
}

// Scoring

interface Pair {
    meeting: string;
    same: boolean;
    short: boolean;
    /** Both lines in one 300 s window of one piece: the only pairs a native (300 s) route can join. */
    sameWindow: boolean;
    scores: Record<string, number>;
}

const EMBED_METHODS = ["cam-early", "cam-middle", "cam-late", "cam-avg3", "wespeaker-middle"] as const;
const BINARY_METHODS = ["provider", ...DIARIZER_PARTS] as const;
const METHODS = [...BINARY_METHODS, ...EMBED_METHODS] as const;
type Method = (typeof METHODS)[number];

interface Loaded {
    prepared: Prepared;
    embed: {
        elapsedMs: number;
        decodeMs: number;
        missing: Record<string, number>;
        cosines: Record<string, Array<Array<number | null>>>;
    };
    diarized: Partial<
        Record<
            (typeof DIARIZER_PARTS)[number],
            { groups: Array<string | null>; speechSec: number[]; runs: unknown[]; elapsedMs: number; unread?: number[] }
        >
    >;
    usable: number[];
    short: Set<number>;
    avg3: Array<Array<number | null>>;
}

function load(dir: string, id: string): Loaded | undefined {
    const file = (part: string) => join(dir, `${id}.${part}.json`);
    if (!existsSync(file("embed")) || !existsSync(file("recording"))) {
        return undefined;
    }
    const prepared = readJson<Prepared>(file("prepared"));
    const embed = readJson<Loaded["embed"]>(file("embed"));
    const diarized: Loaded["diarized"] = {};
    for (const part of DIARIZER_PARTS) {
        // A route that refused a piece says nothing about its lines: leave the method out instead of scoring "split".
        const one = existsSync(file(part))
            ? readJson<NonNullable<Loaded["diarized"][typeof part]>>(file(part))
            : undefined;
        if (one && (one.runs as Array<{ kind: string }>).every((run) => run.kind === "ok")) {
            diarized[part] = one;
        }
    }
    const { early, middle, late } = embed.cosines as Record<string, Array<Array<number | null>>>;
    const avg3 = early!.map((row, i) =>
        row.map((value, j) => {
            const three = [value, middle![i]![j], late![i]![j]];
            return three.every((v) => v !== null) ? (three as number[]).reduce((a, b) => a + b, 0) / 3 : null;
        })
    );
    // A line every embedding method could read; the others are reported and left out of every method alike.
    const usable = prepared.lines
        .map((_, i) => i)
        .filter((i) => ["early", "middle", "late", "weMiddle"].every((key) => embed.cosines[key]![i]![i] !== null));
    const speech = diarized.recording!.speechSec;
    const short = new Set(usable.filter((i) => speech[i]! < MIN_SPEECH_SEC));
    return { prepared, embed, diarized, usable, short, avg3 };
}

function pairsOf(meeting: Loaded): Pair[] {
    const { prepared, embed, diarized, usable, short, avg3 } = meeting;
    const pairs: Pair[] = [];
    const cos = embed.cosines as Record<string, Array<Array<number | null>>>;
    for (const [n, i] of usable.entries()) {
        for (const j of usable.slice(n + 1)) {
            const a = prepared.lines[i]!;
            const b = prepared.lines[j]!;
            const scores: Record<string, number> = {
                provider: a.label === b.label ? 1 : 0,
                "cam-early": cos.early![i]![j]!,
                "cam-middle": cos.middle![i]![j]!,
                "cam-late": cos.late![i]![j]!,
                "cam-avg3": avg3[i]![j]!,
                "wespeaker-middle": cos.weMiddle![i]![j]!,
            };
            for (const part of DIARIZER_PARTS) {
                const groups = diarized[part]?.groups;
                const unread = new Set(diarized[part]?.unread ?? []);
                if (groups && !unread.has(i) && !unread.has(j)) {
                    scores[part] = groups[i] !== null && groups[i] === groups[j] ? 1 : 0;
                }
            }
            pairs.push({
                meeting: prepared.id,
                same: a.person === b.person,
                short: short.has(i) || short.has(j),
                sameWindow: a.piece === b.piece && windowOf(a) === windowOf(b),
                scores,
            });
        }
    }
    return pairs;
}

/** Area under the ranking curve: the chance a same-person pair scores above a different-person pair (ties half). */
function auc(pairs: readonly Pair[], method: Method): number | null {
    const rows = pairs.filter((p) => p.scores[method] !== undefined);
    const pos = rows.filter((p) => p.same).length;
    const neg = rows.length - pos;
    if (!pos || !neg) {
        return null;
    }
    const sorted = [...rows].sort((a, b) => a.scores[method]! - b.scores[method]!);
    let rankSum = 0;
    for (let i = 0; i < sorted.length; ) {
        let j = i;
        while (j < sorted.length && sorted[j]!.scores[method] === sorted[i]!.scores[method]) {
            j++;
        }
        const rank = (i + 1 + j) / 2;
        for (let k = i; k < j; k++) {
            if (sorted[k]!.same) {
                rankSum += rank;
            }
        }
        i = j;
    }
    return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

function counts(pairs: readonly Pair[], predict: (p: Pair) => boolean) {
    let correct = 0;
    let falseSplit = 0;
    let falseJoin = 0;
    for (const pair of pairs) {
        const said = predict(pair);
        if (said === pair.same) {
            correct++;
        } else if (pair.same) {
            falseSplit++;
        } else {
            falseJoin++;
        }
    }
    return {
        pairs: pairs.length,
        correct,
        falseSplit,
        falseJoin,
        accuracy: pairs.length ? correct / pairs.length : null,
    };
}

/** The cutoff with the most correct pairs (the middle of the best run of cut points). */
function bestCutoff(pairs: readonly Pair[], method: Method): number {
    const values = [...new Set(pairs.map((p) => p.scores[method]!))].sort((a, b) => a - b);
    const cuts = [values[0]! - 1e-6, ...values.slice(1).map((v, i) => (v + values[i]!) / 2), values.at(-1)! + 1e-6];
    let best = -1;
    let chosen: number[] = [];
    for (const cut of cuts) {
        const right = counts(pairs, (p) => p.scores[method]! >= cut).correct;
        if (right > best) {
            best = right;
            chosen = [cut];
        } else if (right === best) {
            chosen.push(cut);
        }
    }
    return chosen[Math.floor(chosen.length / 2)]!;
}

function mulberry(seed: number): () => number {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function bootstrap(byMeeting: Map<string, Pair[]>, method: Method, times: number): [number, number] | null {
    const ids = [...byMeeting.keys()];
    const random = mulberry(20261219);
    const values: number[] = [];
    for (let n = 0; n < times; n++) {
        const sample: Pair[] = [];
        for (let k = 0; k < ids.length; k++) {
            sample.push(...byMeeting.get(ids[Math.floor(random() * ids.length)]!)!);
        }
        const value = auc(sample, method);
        if (value !== null) {
            values.push(value);
        }
    }
    if (!values.length) {
        return null;
    }
    values.sort((a, b) => a - b);
    return [
        values[Math.floor(values.length * 0.025)]!,
        values[Math.min(values.length - 1, Math.floor(values.length * 0.975))]!,
    ];
}

function round(value: number | null | undefined, digits = 4): number | null {
    return value === null || value === undefined ? null : Math.round(value * 10 ** digits) / 10 ** digits;
}

/**
 * Pair scores of one panel. A cutoff is fitted on the other meetings of the panel (leave one meeting out), or, with
 * `fitOn`, on those pairs only (the control is scored with the cutoff of the held-out meetings).
 */
function scorePanel(meetings: Loaded[], bucket: "main" | "short" | "window", times: number, fitOn?: readonly Pair[]) {
    const byMeeting = new Map<string, Pair[]>();
    for (const meeting of meetings) {
        byMeeting.set(
            meeting.prepared.id,
            pairsOf(meeting).filter((p) =>
                bucket === "short" ? p.short : !p.short && (bucket === "main" || p.sameWindow)
            )
        );
    }
    const all = [...byMeeting.values()].flat();
    const methods = Object.fromEntries(
        METHODS.filter((method) => all.some((p) => p.scores[method] !== undefined)).map((method) => {
            const rows = all.filter((p) => p.scores[method] !== undefined);
            const perMeeting = Object.fromEntries(
                [...byMeeting.entries()].map(([id, pairs]) => {
                    const own = pairs.filter((p) => p.scores[method] !== undefined);
                    return [
                        id,
                        {
                            pairs: own.length,
                            same: own.filter((p) => p.same).length,
                            auc: round(auc(own, method)),
                        },
                    ];
                })
            );
            const isEmbedding = (EMBED_METHODS as readonly string[]).includes(method);
            const result: Record<string, unknown> = {
                pairs: rows.length,
                same: rows.filter((p) => p.same).length,
                auc: round(auc(rows, method)),
                aucInterval: bootstrap(
                    new Map(
                        [...byMeeting.entries()].map(([id, pairs]) => [
                            id,
                            pairs.filter((p) => p.scores[method] !== undefined),
                        ])
                    ),
                    method,
                    times
                )?.map((v) => round(v)),
                perMeeting,
            };
            if (isEmbedding) {
                result.fixed = { cutoff: FIXED_CUTOFF, ...counts(rows, (p) => p.scores[method]! >= FIXED_CUTOFF) };
                const lomo = { pairs: 0, correct: 0, falseSplit: 0, falseJoin: 0 };
                const cutoffs: Record<string, number> = {};
                for (const [id, held] of byMeeting.entries()) {
                    const others = fitOn ?? all.filter((p) => p.meeting !== id);
                    if (!held.length || !others.length) {
                        continue;
                    }
                    const cut = bestCutoff(others, method);
                    cutoffs[id] = round(cut)!;
                    const one = counts(held, (p) => p.scores[method]! >= cut);
                    lomo.pairs += one.pairs;
                    lomo.correct += one.correct;
                    lomo.falseSplit += one.falseSplit;
                    lomo.falseJoin += one.falseJoin;
                }
                result.lomo = { ...lomo, accuracy: round(lomo.pairs ? lomo.correct / lomo.pairs : null), cutoffs };
            } else {
                result.decision = counts(rows, (p) => p.scores[method] === 1);
            }
            return [method, result];
        })
    );
    return { meetings: byMeeting.size, pairs: all.length, same: all.filter((p) => p.same).length, methods };
}

/** Regroup the room lines per meeting: cam-avg3 clustering at the LOMO cutoff, next to the diarizers' own groups. */
function clustering(meetings: Loaded[], fitOn?: readonly Pair[]) {
    const mainPairs = new Map(meetings.map((m) => [m.prepared.id, pairsOf(m).filter((p) => !p.short)]));
    const rows = meetings.map((meeting) => {
        const id = meeting.prepared.id;
        const items = meeting.usable.filter((i) => !meeting.short.has(i));
        const personOf = (i: number) => meeting.prepared.lines[i]!.person;
        const truthPeople = new Set(items.map(personOf)).size;
        const others =
            fitOn ?? meetings.filter((m) => m.prepared.id !== id).flatMap((m) => mainPairs.get(m.prepared.id)!);
        const cut = others.length ? bestCutoff(others, "cam-avg3") : FIXED_CUTOFF;
        const groups = cluster(items, (a, b) => meeting.avg3[a]![b]!, cut);
        const camOf = new Map(groups.flatMap((group, k) => group.map((i) => [i, k] as [number, number])));
        const result: Record<string, unknown> = {
            lines: items.length,
            truthPeople,
            "cam-avg3": { cutoff: round(cut), clusters: groups.length, ...pairwiseF1(items, camOf, personOf) },
        };
        for (const part of DIARIZER_PARTS) {
            const assigned = meeting.diarized[part]?.groups;
            const unread = new Set(meeting.diarized[part]?.unread ?? []);
            // Compare on the same lines only: a meeting with a refused window drops out of that route's clustering.
            if (!assigned || items.some((i) => unread.has(i))) {
                continue;
            }
            const names = new Map<string, number>();
            const of = new Map<number, number>();
            for (const i of items) {
                const group = assigned[i] ?? `alone-${i}`;
                if (!names.has(group)) {
                    names.set(group, names.size);
                }
                of.set(i, names.get(group)!);
            }
            result[part] = { clusters: names.size, ...pairwiseF1(items, of, personOf) };
        }
        return [id, result] as const;
    });
    const pooled: Record<string, unknown> = {};
    for (const method of ["cam-avg3", ...DIARIZER_PARTS]) {
        const parts = rows
            .map(([, row]) => row[method] as { tp: number; fp: number; fn: number } | undefined)
            .filter((row) => row !== undefined);
        if (!parts.length) {
            continue;
        }
        const tp = parts.reduce((s, r) => s + r.tp, 0);
        const fp = parts.reduce((s, r) => s + r.fp, 0);
        const fn = parts.reduce((s, r) => s + r.fn, 0);
        const precision = tp / (tp + fp || 1);
        const recall = tp / (tp + fn || 1);
        const f1s = rows
            .map(([, row]) => (row[method] as { f1?: number } | undefined)?.f1)
            .filter((v): v is number => v !== undefined);
        pooled[method] = {
            meetings: parts.length,
            precision: round(precision),
            recall: round(recall),
            f1: round(precision + recall ? (2 * precision * recall) / (precision + recall) : 0),
            meanMeetingF1: round(f1s.reduce((a, b) => a + b, 0) / (f1s.length || 1)),
        };
    }
    return { pooled, perMeeting: Object.fromEntries(rows) };
}

function score(): void {
    const dir = cacheDir();
    if (!args.out) {
        throw new Error("--out <file.json> is required");
    }
    const manifest = readJson<{ meetings: string[]; excluded: Excluded[] }>(join(dir, "manifest.json"));
    const loaded = manifest.meetings.map((id) => [id, load(dir, id)] as const);
    const missing = loaded.filter(([, m]) => !m).map(([id]) => id);
    const ready = loaded.flatMap(([, m]) => (m ? [m] : []));
    const control = ready.filter((m) => m.prepared.date === args.control);
    const held = ready.filter((m) => m.prepared.date !== args.control);
    const times = Number(args.boot);
    const describe = (m: Loaded) => ({
        id: m.prepared.id,
        date: m.prepared.date,
        people: m.prepared.people,
        roomLines: m.prepared.lines.length,
        usable: m.usable.length,
        short: m.short.size,
        unreadable: m.prepared.lines.length - m.usable.length,
        sides: m.prepared.sides,
        embedMs: Math.round(m.embed.elapsedMs),
        decodeMs: Math.round(m.embed.decodeMs),
        diarizerMs: Object.fromEntries(
            Object.entries(m.diarized).map(([part, value]) => [part, Math.round(value!.elapsedMs)])
        ),
        diarizerRuns: Object.fromEntries(Object.entries(m.diarized).map(([part, value]) => [part, value!.runs])),
    });
    const heldMain = held.flatMap((m) => pairsOf(m).filter((p) => !p.short));
    const heldShort = held.flatMap((m) => pairsOf(m).filter((p) => p.short));
    const heldWindow = heldMain.filter((p) => p.sameWindow);
    const panel = (meetings: Loaded[], fit?: boolean) =>
        meetings.length
            ? {
                  meetings: meetings.map(describe),
                  main: scorePanel(meetings, "main", times, fit ? heldMain : undefined),
                  short: scorePanel(meetings, "short", times, fit ? heldShort : undefined),
                  sameWindow: scorePanel(meetings, "window", times, fit ? heldWindow : undefined),
                  clustering: clustering(meetings, fit ? heldMain : undefined),
              }
            : null;
    const result = {
        generatedAt: new Date().toISOString(),
        settings: {
            roomMinShare: ROOM_MIN_SHARE,
            minPeople: MIN_PEOPLE,
            minLines: MIN_LINES,
            minSpeechSec: MIN_SPEECH_SEC,
            cutSec: CUT_SAMPLES / RATE,
            fixedCutoff: FIXED_CUTOFF,
            bootstrap: times,
            control: args.control,
        },
        missing,
        excluded: manifest.excluded,
        heldOut: panel(held),
        control: panel(control, true),
    };
    writeJson(args.out, result);
    out.info(`scored ${held.length} held-out and ${control.length} control meetings; missing ${missing.length}`);
}

if (phase === "prepare") {
    await prepare();
} else if (phase === "measure") {
    await measure();
} else if (phase === "score") {
    score();
} else {
    throw new Error("Usage: room-pairs.ts <prepare|measure|score> --cache <dir> ...");
}
