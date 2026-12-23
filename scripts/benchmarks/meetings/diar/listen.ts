/**
 * The room-truth listening page: lines of shared-room meetings for the owner to name by ear, chosen from the
 * transcript and the measured microphone side only, never from a diarizer's groups.
 *
 * It only runs on a scratch home (GENESIS_TOOLS_HOME set, not the user's home), because measuring the channels
 * writes evidence caches into the record folder. Two phases:
 *
 *   bun scripts/benchmarks/meetings/diar/listen.ts prepare --cache <dir> --meeting <record id> [--bench <dir>] [--tracks]
 *   bun scripts/benchmarks/meetings/diar/listen.ts page --cache <dir> --people <file.json> --out <data.json>
 *        [--ledger <ledger.json>] [--exclude <file.json>] [--per 30] [--seed 1219] [--me <the owner's name>]
 *        [--only <file.json>]   (exactly these `{ meeting, line, fromSec?, toSec?, channel?, saved?, savedBefore? }` rows,
 *        also lines that already hold a name: a second hearing of lines where the voice and the record disagree; a row
 *        with its own times needs no candidate line, and a meeting without a row is left out. `channel` is `mic` (the
 *        default), `call` or `both`; the last two need a meeting that was prepared with `--tracks`. `saved` is
 *        `{ name, note? }`, the name that the store holds for this sound now: the page shows it, and marks an answer that
 *        is another name. `savedBefore` is the name before the last change of the store, for a page that asks whether
 *        the change was right; `--saved-label` and `--saved-before-label` name the two)
 *
 * `prepare` decodes the room channel of one record into BENCH/own/<record id>/mic.wav (16 kHz mono, sample 0 is
 * second 0 of the record clock, silence between joined pieces) and writes the record's candidate lines into the
 * cache. `page` picks the lines and cuts each one with its context into an embedded Opus clip. With `--tracks`,
 * `prepare` writes the room and the call channel into the cache instead and leaves BENCH/own alone, so a meeting that
 * is only listened to does not join the own corpus.
 *
 * `--people` maps a record id to `{ date, room: string[], call: string[] }`, the choices of that meeting. It holds
 * real names, so it lives outside the repository, like the page data it produces. `--me` is the owner's name as
 * the choices spell it; the page marks that choice "(me)". `--title` and `--about` replace the heading and the text
 * below it, for a page whose lines were not picked at random from the room side; `--purpose` says what the answers are
 * for. `apply-voices.ts` gives the answers to the store. The page itself is `listen-page/RoomTruth.tsx`, and
 * its header holds the steps from the data file to the checked HTML file.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseNonNegativeInt, parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { ChannelLayout } from "@genesiscz/utils/meetings/energy";
import { MeetingStore, type SourceAudioPiece } from "@genesiscz/utils/meetings/record";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { channelLines } from "../../../../src/meetings/lib/channel-operation";
import { decodeTrack } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { channels } from "../../../../src/meetings/lib/engine/signal/ChannelEvidence";
import { channelForSeat } from "../../../../src/meetings/lib/engine/signal/channel";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { recordSourceAudio } from "../../../../src/meetings/lib/source-audio";
import { sourceRefOf } from "../../../../src/meetings/lib/sources";
import { collectTruth } from "../truth";
import { askedLines } from "./lines";
import type { TruthLedger } from "./types";

const RATE = 16000;
/** The measured microphone share from which a line is on the room side (`room-pairs.ts` uses the same cutoff). */
const ROOM_MIN_SHARE = 0.85;
const MIN_LINE_SEC = 2.5;
/** A longer span is mostly the pause before the next line, so it is a poor clip. */
const MAX_LINE_SEC = 9;
const CONTEXT_SEC = 5;
/** A line plays this much before its first and after its last word, because the source's times are not exact. */
const EDGE_SEC = 0.4;

const [phase, ...rest] = process.argv.slice(2);
const args = parseArgs({
    args: rest,
    options: {
        cache: { type: "string" },
        meeting: { type: "string" },
        bench: { type: "string" },
        people: { type: "string" },
        out: { type: "string" },
        ledger: { type: "string" },
        exclude: { type: "string" },
        only: { type: "string" },
        per: { type: "string", default: "30" },
        seed: { type: "string", default: "1219" },
        me: { type: "string" },
        tracks: { type: "boolean", default: false },
        title: { type: "string" },
        about: { type: "string" },
        purpose: { type: "string" },
        "saved-label": { type: "string" },
        "saved-before-label": { type: "string" },
    },
}).values;

interface Candidate {
    index: number;
    fromSec: number;
    toSec: number;
    micShare: number;
}

interface Prepared {
    id: string;
    source: string;
    durationSec: number;
    /** Lines a person already decided in the record: never asked again. */
    decided: number[];
    candidates: Candidate[];
    /** Where the source heard the words of each line, by line index. A line lasts until the next one starts. */
    spoken: Record<number, { fromSec: number; toSec: number }>;
    sides: { room: number; call: number; between: number; unmeasured: number; short: number; long: number };
    roomBy: "measured share" | "no call audio";
    mic: string;
    /** The call channel, only after `prepare --tracks` and only when the recording has one. */
    call?: string;
}

type Channel = "mic" | "call" | "both";

/** A name as the store shows it: empty when it names nobody, `several` for several people. */
interface SavedName {
    name: string;
    /** How sure the store is, in words for the owner: "a guess of 62 %". */
    note?: string;
}

interface OnlyRow {
    meeting: string;
    line: number;
    fromSec?: number;
    toSec?: number;
    channel?: Channel;
    /** The name that is saved for this sound now; the page shows it and marks an answer that differs. */
    saved?: SavedName;
    savedBefore?: SavedName;
}

interface People {
    date: string;
    room: string[];
    call: string[];
}

function scratchHome(): void {
    const home = env.get("GENESIS_TOOLS_HOME");
    if (!home) {
        throw new Error("Set GENESIS_TOOLS_HOME to a scratch copy: measuring channels writes into the record folder.");
    }
    if (realpathSync(home) === realpathSync(homedir())) {
        throw new Error("GENESIS_TOOLS_HOME is the user's home; use a scratch copy.");
    }
}

function required(name: "cache" | "meeting" | "people" | "out"): string {
    const value = args[name];
    if (!value) {
        throw new Error(`--${name} is required`);
    }
    return value;
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

function writeJson(file: string, value: unknown): void {
    writeFileSync(file, SafeJSON.stringify(value, null, 1), { mode: 0o600 });
}

/** BENCH: the benchmark data of the user's own GenesisTools home, which the scratch home override must not move. */
function benchDir(): string {
    return args.bench ?? genesisToolsDirIn(homedir(), "benchmarks", "meetings");
}

function wav16(samples: Float32Array): Buffer {
    const bytes = samples.length * 2;
    const wav = Buffer.alloc(44 + bytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + bytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes, 40);
    const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, samples.length);
    for (let i = 0; i < samples.length; i++) {
        pcm[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i]! * 32768)));
    }
    return wav;
}

/** The channel of a seat in one piece. A piece without a layout of its own, or an unknown one, takes the record's. */
function seatChannel(options: {
    piece: SourceAudioPiece;
    layout: ChannelLayout | undefined;
    seat: "mic" | "call";
}): 0 | 1 | undefined {
    const { piece, seat } = options;
    const layout = piece.layout && piece.layout !== "unknown" ? piece.layout : options.layout;
    return layout ? channelForSeat({ seat, layout }) : undefined;
}

/** One channel of a record on the record clock, with silence between joined pieces. */
async function wholeTrack(options: {
    id: string;
    pieces: readonly SourceAudioPiece[];
    layout: ChannelLayout | undefined;
    seat: "mic" | "call";
}): Promise<Float32Array> {
    const parts: Array<{ at: number; samples: Float32Array }> = [];
    for (const piece of options.pieces) {
        const channel = seatChannel({ piece, layout: options.layout, seat: options.seat });
        if (channel === undefined) {
            throw new Error(
                `${options.id}: a piece has no ${options.seat} channel (layout ${piece.layout}, record ${options.layout})`
            );
        }
        const { pcm } = await decodeTrack({ piece, seat: options.seat, channel });
        parts.push({ at: Math.round((piece.offsetMs / 1000) * RATE), samples: pcm.copySamples() });
    }
    const whole = new Float32Array(Math.max(...parts.map((part) => part.at + part.samples.length)));
    for (const part of parts) {
        whole.set(part.samples, part.at);
    }
    return whole;
}

async function prepare(): Promise<void> {
    scratchHome();
    const cache = required("cache");
    const id = required("meeting");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const store = new MeetingStore();
    const record = store.read(id);
    if (!record) {
        throw new Error(`no record ${id} in the scratch store`);
    }

    const opened = OpenedMeeting.of(store, record);
    const meeting = await opened.meeting();
    const lines = new TranscriptLines(meeting.transcript);
    const { truth } = collectTruth({ record, lines, relayed: new Set() });

    const audio = recordSourceAudio(record);
    if (!audio || !existsSync(audio.path)) {
        throw new Error(`${id} has no preserved source audio`);
    }
    await opened.prepareChannels(channels.create("measured"));
    // A meeting without call audio never calibrates (no call segments); the provider's channel layout holds then.
    const calibrated = (await opened.energy()).calibration?.layout;
    const layout = calibrated && calibrated !== "unknown" ? calibrated : (await opened.linked()).source.sourceLayout;
    const layoutFrom = calibrated && calibrated !== "unknown" ? "calibration" : "source";
    const pieces = audio.pieces ?? [{ ...audio, offsetMs: 0, layout }];

    const whole = await wholeTrack({ id, pieces, layout, seat: "mic" });
    const total = whole.length;
    let mic = join(cache, `${id}.mic.wav`);
    let call: string | undefined;
    if (args.tracks) {
        writeFileSync(mic, wav16(whole), { mode: 0o600 });
        if (layoutFrom === "calibration") {
            call = join(cache, `${id}.call.wav`);
            writeFileSync(call, wav16(await wholeTrack({ id, pieces, layout, seat: "call" })), { mode: 0o600 });
        }
    } else {
        const dir = join(benchDir(), "own", id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        mic = join(dir, "mic.wav");
        writeFileSync(mic, wav16(whole), { mode: 0o600 });
        writeJson(join(dir, "mic.json"), {
            record: id,
            sampleRate: RATE,
            clock: "record",
            layoutFrom,
            seconds: total / RATE,
            pieces: pieces.map((piece) => ({
                sha256: piece.sha256,
                offsetMs: piece.offsetMs,
                layout: piece.layout ?? layout,
                channel: seatChannel({ piece, layout, seat: "mic" }),
            })),
            writtenAt: new Date().toISOString(),
        });
    }

    const sides = { room: 0, call: 0, between: 0, unmeasured: 0, short: 0, long: 0 };
    const candidates: Candidate[] = [];
    const spoken = Object.fromEntries(
        (await opened.spokenLines()).flatMap((line, index) => (line.spoken ? [[index, line.spoken]] : []))
    );
    for (const line of await channelLines(opened)) {
        const span = lines.span(line.index);
        const heard = spoken[line.index] ?? span;
        // Without a calibration (no call audio was recorded) every line is on the microphone side.
        const share = layoutFrom === "source" ? 1 : line.channel?.micShare;
        if (!span || !heard || share == null) {
            sides.unmeasured += 1;
            continue;
        }
        if (share < ROOM_MIN_SHARE) {
            sides[share <= 0.2 ? "call" : "between"] += 1;
            continue;
        }
        sides.room += 1;
        const seconds = heard.toSec - heard.fromSec;
        if (seconds < MIN_LINE_SEC) {
            sides.short += 1;
            continue;
        }
        if (seconds > MAX_LINE_SEC) {
            sides.long += 1;
            continue;
        }
        candidates.push({ index: line.index, fromSec: span.fromSec, toSec: span.toSec, micShare: share });
    }

    const prepared: Prepared = {
        id,
        source: sourceRefOf(record)?.sourceMeetingId ?? id,
        durationSec: total / RATE,
        decided: [...truth.keys()].sort((a, b) => a - b),
        candidates,
        spoken,
        sides,
        roomBy: layoutFrom === "source" ? "no call audio" : "measured share",
        mic,
        ...(call ? { call } : {}),
    };
    writeJson(join(cache, `${id}.lines.json`), prepared);
    out.info(
        `${id}: ${Math.round(total / RATE / 60)} min, room ${sides.room} (short ${sides.short}, long ${sides.long}), ` +
            `call ${sides.call}, between ${sides.between}, unmeasured ${sides.unmeasured}, candidates ${candidates.length}, decided ${truth.size}`
    );
}

/** mulberry32: a small seeded generator, so the same seed picks the same lines. */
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

/** One line from each of `count` equal time buckets; an empty bucket gives its turn to the nearest bucket with lines left. */
export function pickSpread<T extends { fromSec: number }>(
    lines: readonly T[],
    count: number,
    durationSec: number,
    next: () => number
): T[] {
    const buckets: T[][] = Array.from({ length: count }, () => []);
    for (const line of lines) {
        const bucket = Math.min(count - 1, Math.max(0, Math.floor((line.fromSec / durationSec) * count)));
        buckets[bucket]!.push(line);
    }
    const picked: T[] = [];
    for (let turn = 0; turn < count && picked.length < Math.min(count, lines.length); turn++) {
        const order = Array.from({ length: count }, (_, i) => i).sort(
            (a, b) => Math.abs(a - turn) - Math.abs(b - turn) || a - b
        );
        const bucket = order.map((i) => buckets[i]!).find((held) => held.length > 0);
        if (!bucket) {
            break;
        }
        const [line] = bucket.splice(Math.floor(next() * bucket.length), 1);
        picked.push(line!);
    }
    return picked.sort((a, b) => a.fromSec - b.fromSec);
}

/** Cuts one clip into a seekable WebM file (a piped WebM has no cues, so a browser cannot seek in it). */
async function opus(options: {
    tracks: readonly string[];
    fromSec: number;
    seconds: number;
    file: string;
}): Promise<string> {
    const { tracks, fromSec, seconds, file } = options;
    const proc = Bun.spawn(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            ...tracks.flatMap((track) => ["-ss", fromSec.toFixed(3), "-t", seconds.toFixed(3), "-i", track]),
            ...(tracks.length > 1
                ? ["-filter_complex", `amix=inputs=${tracks.length}:duration=longest:normalize=0,alimiter=limit=0.95`]
                : []),
            "-c:a",
            "libopus",
            "-b:a",
            "32k",
            "-application",
            "voip",
            file,
        ],
        { stdout: "ignore", stderr: "pipe" }
    );
    const [error, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
    if (code !== 0 || bytes.byteLength === 0) {
        throw new Error(`ffmpeg failed on ${tracks.join(" and ")} at ${fromSec}: ${error.trim()}`);
    }
    return `data:audio/webm;base64,${bytes.toString("base64")}`;
}

/** The files a clip is cut from: the room channel, the call channel, or both together. */
function clipTracks(prepared: { id: string; mic: string; call?: string }, channel: Channel = "mic"): string[] {
    if (channel === "mic") {
        return [prepared.mic];
    }

    if (!prepared.call) {
        throw new Error(`${prepared.id} has no call channel in the cache; run prepare with --tracks`);
    }

    return channel === "call" ? [prepared.call] : [prepared.mic, prepared.call];
}

/** A saved name that no choice spells the same way would mark every answer as another name. */
function checkSpelling(options: { row: OnlyRow; choices: People }): void {
    const known = new Set(["", "several", "someone-else", ...options.choices.room, ...options.choices.call]);
    for (const saved of [options.row.saved, options.row.savedBefore]) {
        if (saved && !known.has(saved.name)) {
            throw new Error(`${options.row.meeting} line ${options.row.line}: no choice is spelled "${saved.name}"`);
        }
    }
}

/** The side a clip lets the owner hear. A clip of both channels has a voice of either one. */
const SIDE_OF: Record<Channel, "room" | "call" | "unknown"> = { mic: "room", call: "call", both: "unknown" };

async function page(): Promise<void> {
    const cache = required("cache");
    const people = readJson<Record<string, People>>(required("people"));
    const per = parsePositiveInt("--per")(args.per);
    const seed = parseNonNegativeInt(args.seed, "--seed");
    const next = random(seed);
    const known = new Set<string>();
    if (args.ledger && existsSync(args.ledger)) {
        for (const line of readJson<TruthLedger>(args.ledger).lines) {
            known.add(`${line.meeting}#${line.line}`);
        }
    }
    if (args.exclude) {
        for (const { meeting, line } of readJson<Array<{ meeting: string; line: number }>>(args.exclude)) {
            known.add(`${meeting}#${line}`);
        }
    }

    // A row with its own times needs no candidate: a line the record already names is not one.
    const only = args.only
        ? new Map(readJson<OnlyRow[]>(args.only).map((row) => [`${row.meeting}#${row.line}`, row]))
        : undefined;
    const meetings = [];
    for (const [id, choices] of Object.entries(people)) {
        const rows = only && [...only.values()].filter((row) => row.meeting === id);
        if (rows && !rows.length) {
            continue;
        }

        const prepared = readJson<Prepared>(join(cache, `${id}.lines.json`));
        const decided = new Set(prepared.decided);
        const open = rows
            ? askedLines(rows, prepared.candidates)
            : prepared.candidates.filter((line) => !decided.has(line.index) && !known.has(`${id}#${line.index}`));
        if (rows && !open.length) {
            continue;
        }

        const picked = rows ? open : pickSpread(open, per, prepared.durationSec, next);
        const items = [];
        const clips = join(cache, "clips", id);
        mkdirSync(clips, { recursive: true, mode: 0o700 });
        for (const line of picked) {
            // "Play line" ends with the words, so nobody waits through the pause before the next line.
            const heard = prepared.spoken?.[line.index];
            const start = heard ? Math.max(line.fromSec, heard.fromSec - EDGE_SEC) : line.fromSec;
            const end = heard ? Math.min(line.toSec, heard.toSec + EDGE_SEC) : line.toSec;
            const from = Math.max(0, start - CONTEXT_SEC);
            const lead = start - from;
            const seconds = Math.min(prepared.durationSec, end + CONTEXT_SEC) - from;
            const row = only?.get(`${id}#${line.index}`);
            if (row) {
                checkSpelling({ row, choices });
            }

            items.push({
                line: line.index,
                from: line.fromSec,
                to: line.toSec,
                seconds: end - start,
                side: SIDE_OF[row?.channel ?? "mic"],
                clipFrom: from,
                lead,
                audio: await opus({
                    tracks: clipTracks(prepared, row?.channel),
                    fromSec: from,
                    seconds,
                    file: join(clips, `${line.index}.webm`),
                }),
                ...(row?.saved ? { saved: row.saved } : {}),
                ...(row?.savedBefore ? { savedBefore: row.savedBefore } : {}),
            });
        }
        meetings.push({ meeting: id, date: choices.date, room: choices.room, call: choices.call, items });
        const listen = items.reduce((sum, item) => sum + item.seconds, 0);
        out.info(
            `${id}: ${items.length} items of ${open.length} open lines, ${(listen / 60).toFixed(1)} min of line audio`
        );
    }
    writeJson(required("out"), {
        check: "room-truth-v1",
        seed,
        ...(args.me ? { me: args.me } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.about ? { about: args.about } : {}),
        ...(args.purpose ? { purpose: args.purpose } : {}),
        ...(args["saved-label"] ? { savedLabel: args["saved-label"] } : {}),
        ...(args["saved-before-label"] ? { savedBeforeLabel: args["saved-before-label"] } : {}),
        meetings,
    });
}

if (import.meta.main) {
    if (phase === "prepare") {
        await prepare();
    } else if (phase === "page") {
        await page();
    } else {
        throw new Error("usage: listen.ts prepare|page (see the header of this file)");
    }
}
