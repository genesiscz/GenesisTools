/**
 * The owner's own shared-room meetings. Their truth is per transcript line, not per frame, so they are scored with
 * `LineScore` (`lines.ts`), never with a DER.
 *
 * `prepare` reads a scratch copy of the meeting store (GENESIS_TOOLS_HOME must be set and must not be the user's
 * home, because measuring the channels writes caches into a record). It keeps a meeting with at least 2 people and
 * 6 truth lines on the room side, one record per source meeting, and writes for each:
 *
 *   BENCH/own/<meeting id>/mic.wav    the microphone channel on the record's clock, 16 kHz mono; second 0 of the
 *                                     file is second 0 of the transcript, and a piece without a calibrated layout
 *                                     is silence
 *   BENCH/own/<meeting id>/lines.json the room truth lines with anonymous people (P1, P2) and record seconds
 *
 * The truth comes from BENCH/truth/ledger.json when it holds rows for the meeting, else from `collectTruth`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { channelLines } from "../../../../src/meetings/lib/channel-operation";
import { declaredOrder, decodeTrack, voiceBounds } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { channels } from "../../../../src/meetings/lib/engine/signal/ChannelEvidence";
import { channelForSeat } from "../../../../src/meetings/lib/engine/signal/channel";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { recordSourceAudio } from "../../../../src/meetings/lib/source-audio";
import { sourceRefOf } from "../../../../src/meetings/lib/sources";
import { mergeMatcher } from "../../../../src/meetings/lib/speaker-scores";
import { collectTruth } from "../truth";
import { benchPath, freeBytes } from "./corpus";
import { conflictsOf, inPart, SEVERAL, SOMEONE_ELSE, TRUTH_PARTS, type TruthPart, truthOf } from "./ledger";
import type { Corpus, CorpusItem, TruthLedger } from "./types";

const RATE = 16000;
/** The by-channel room cutoff of `src/meetings/lib/by-channel.ts`. */
export const ROOM_MIN_SHARE = 0.85;
export const MIN_PEOPLE = 2;
export const MIN_LINES = 6;

export interface RoomLine {
    index: number;
    person: string;
    label: string;
    fromSec: number;
    toSec: number;
    micShare: number;
    piece: number;
    fromSample: number;
    toSample: number;
}

export interface Piece {
    path: string;
    sha256: string;
    sourceMeetingId: string;
    offsetMs: number;
    untilSec: number;
    channel: 0 | 1 | null;
}

export interface Prepared {
    id: string;
    date: string;
    source: string;
    truthLines: number;
    people: number;
    pieces: Piece[];
    lines: RoomLine[];
    sides: { room: number; call: number; between: number; unmeasured: number };
    /** The bound production passes for the room side: the people the record seats there, plus one. */
    maxVoices?: number;
}

export interface Excluded {
    id: string;
    date: string;
    reason: string;
    truthLines?: number;
    roomLines?: number;
    roomPeople?: number;
    sides?: Prepared["sides"];
}

/** What `lines.json` holds: no name, no transcript text, no voice vector. */
export interface OwnLines {
    id: string;
    date: string;
    truth: "ledger" | "record";
    people: number;
    /** The roster bound of the room side, as `RecordingInputs` builds it; absent when the record seats nobody there. */
    maxVoices?: number;
    lines: Array<{ line: number; person: string; fromSec: number; toSec: number; micShare: number }>;
}

/** Person per transcript line, by meeting id. */
type LedgerTruth = ReadonlyMap<string, ReadonlyMap<number, string>>;

export function requireScratchHome(): string {
    const home = env.get("GENESIS_TOOLS_HOME");
    if (!home) {
        throw new Error("Set GENESIS_TOOLS_HOME to a scratch copy: this benchmark never reads the user's own store.");
    }

    if (realpathSync(home) === realpathSync(homedir())) {
        throw new Error("GENESIS_TOOLS_HOME is the user's home; use a scratch copy.");
    }

    return home;
}

/** The meeting's truth on room lines, with people and labels renamed P1, L1 in order of first appearance. */
export async function roomTruth(input: {
    store: MeetingStore;
    record: MeetingRecord;
    roomMinShare: number;
    minPeople: number;
    minLines: number;
    ledger?: LedgerTruth;
}): Promise<Prepared | Excluded> {
    const { store, record, roomMinShare } = input;
    const date = record.id.slice(0, 10);
    const excluded = (reason: string, extra: Partial<Excluded> = {}): Excluded => ({
        id: record.id,
        date,
        reason,
        ...extra,
    });
    const opened = OpenedMeeting.of(store, record);
    const meeting = await opened.meeting();
    const lines = new TranscriptLines(meeting.transcript);
    const fromLedger = input.ledger?.get(record.id);
    const truth = fromLedger
        ? new Map([...fromLedger].map(([index, speaker]) => [index, { speaker }]))
        : collectTruth({ record, lines, relayed: new Set() }).truth;
    if (truth.size === 0) {
        return excluded("no truth lines");
    }

    const audio = recordSourceAudio(record);
    if (!audio || !existsSync(audio.path)) {
        return excluded("no preserved source audio", { truthLines: truth.size });
    }

    await opened.prepareChannels(channels.create("measured"));
    const energy = await opened.energy();
    const measured = energy.calibration?.layout;
    // A recording with microphone tags only has no call side to measure against: the engine takes the source's
    // declared channel order there (`declaredOrder`), and every line is a room line.
    const declared =
        measured && measured !== "unknown"
            ? undefined
            : declaredOrder(energy.calibration, (await opened.linked()).source.sourceLayout);
    const layout = declared ?? measured;
    const rawPieces = audio.pieces ?? [{ ...audio, offsetMs: 0, layout }];
    const pieces: Piece[] = [];
    for (const [index, piece] of rawPieces.entries()) {
        const order = piece.layout && piece.layout !== "unknown" ? piece.layout : declared;
        const channel = order ? channelForSeat({ seat: "mic", layout: order }) : undefined;
        // A piece without a calibrated or declared layout has no physical side: its lines count as unmeasured.
        pieces.push({
            path: piece.path,
            sha256: piece.sha256,
            sourceMeetingId: piece.sourceMeetingId,
            offsetMs: piece.offsetMs,
            untilSec: (rawPieces[index + 1]?.offsetMs ?? Number.POSITIVE_INFINITY) / 1000,
            channel: channel ?? null,
        });
    }

    const shares = new Map((await channelLines(opened)).map((line) => [line.index, line.channel?.micShare ?? null]));
    const sides = { room: 0, call: 0, between: 0, unmeasured: 0 };
    const people = new Map<string, string>();
    const labels = new Map<string, string>();
    const room: RoomLine[] = [];
    for (const [index, decided] of [...truth.entries()].sort((a, b) => a[0] - b[0])) {
        const entry = meeting.transcript[index];
        const span = lines.span(index);
        const share = shares.get(index) ?? (declared ? 1 : null);
        if (!entry || !span || share == null) {
            sides.unmeasured += 1;
            continue;
        }

        if (share < roomMinShare) {
            sides[share <= 0.2 ? "call" : "between"] += 1;
            continue;
        }

        const pieceIndex = pieces.findIndex(
            (piece) => span.fromSec >= piece.offsetMs / 1000 && span.toSec <= piece.untilSec
        );
        const piece = pieces[pieceIndex]?.channel === null ? undefined : pieces[pieceIndex];
        // The physical clock of the piece: sample 0 is the piece's second 0 on the record's clock, 16 kHz.
        const fromSample = piece ? Math.ceil((span.fromSec - piece.offsetMs / 1000) * RATE) : -1;
        const toSample = piece ? Math.ceil((span.toSec - piece.offsetMs / 1000) * RATE) : -1;
        if (fromSample < 0 || toSample <= fromSample) {
            sides.unmeasured += 1;
            continue;
        }

        sides.room += 1;
        const key = decided.speaker.normalize("NFC").toLowerCase();
        if (!people.has(key)) {
            people.set(key, `P${people.size + 1}`);
        }

        const label = entry.speaker ?? "";
        if (!labels.has(label)) {
            labels.set(label, `L${labels.size + 1}`);
        }

        room.push({
            index,
            person: people.get(key)!,
            label: labels.get(label)!,
            fromSec: span.fromSec,
            toSec: span.toSec,
            micShare: share,
            piece: pieceIndex,
            fromSample,
            toSample,
        });
    }

    const roomPeople = new Set(room.map((line) => line.person)).size;
    if (roomPeople < input.minPeople || room.length < input.minLines) {
        return excluded(`too few room truth lines or people`, {
            sides,
            truthLines: truth.size,
            roomLines: room.length,
            roomPeople,
        });
    }

    return {
        id: record.id,
        date,
        source: sourceRefOf(record)?.sourceMeetingId ?? record.id,
        truthLines: truth.size,
        people: roomPeople,
        pieces,
        lines: room,
        sides,
        ...voiceBounds(record.seats, "mic", mergeMatcher(opened.peopleMerges)),
    };
}

/** One call counts once: of the records on the same source meeting, keep the one with the most decided lines. */
export function onePerSource(kept: readonly Prepared[]): { meetings: Prepared[]; copies: Excluded[] } {
    const bySource = new Map<string, Prepared>();
    const copies: Excluded[] = [];
    for (const one of kept) {
        const held = bySource.get(one.source);
        if (!held || one.truthLines > held.truthLines) {
            if (held) {
                copies.push({ id: held.id, date: held.date, reason: "copy of the same source" });
            }

            bySource.set(one.source, one);
        } else {
            copies.push({ id: one.id, date: one.date, reason: "copy of the same source" });
        }
    }

    return { meetings: [...bySource.values()].sort((a, b) => a.id.localeCompare(b.id)), copies };
}

/** Every record's room truth, kept and excluded, as `room-pairs.ts prepare` and `own` prepare select it. */
export async function selectRoomMeetings(input: {
    roomMinShare: number;
    ledger?: LedgerTruth;
}): Promise<{ meetings: Prepared[]; excluded: Excluded[] }> {
    const store = new MeetingStore();
    const kept: Prepared[] = [];
    const excluded: Excluded[] = [];
    for (const record of store.list()) {
        try {
            const result = await roomTruth({
                store,
                record,
                roomMinShare: input.roomMinShare,
                minPeople: MIN_PEOPLE,
                minLines: MIN_LINES,
                ledger: input.ledger,
            });
            if ("reason" in result) {
                excluded.push(result);
            } else {
                kept.push(result);
            }
        } catch (error) {
            excluded.push({
                id: record.id,
                date: record.id.slice(0, 10),
                reason: `failed: ${error instanceof Error ? error.message : String(error)}`,
            });
        }
    }

    const { meetings, copies } = onePerSource(kept);
    return { meetings, excluded: [...excluded, ...copies] };
}

function readLedger(): LedgerTruth | undefined {
    const file = benchPath("truth", "ledger.json");
    if (!existsSync(file)) {
        return undefined;
    }

    const ledger = SafeJSON.parse(readFileSync(file, "utf8")) as TruthLedger;
    const disputed = new Set(conflictsOf(ledger.lines).map((conflict) => `${conflict.meeting}#${conflict.line}`));
    const byMeeting = new Map<string, Map<number, string>>();
    for (const row of ledger.lines) {
        // A line with several voices, or with a voice nobody named, has no single person to score a group against.
        if (disputed.has(`${row.meeting}#${row.line}`) || row.person === SEVERAL || row.person === SOMEONE_ELSE) {
            continue;
        }

        const lines = byMeeting.get(row.meeting) ?? new Map<number, string>();
        lines.set(row.line, row.person);
        byMeeting.set(row.meeting, lines);
    }

    return byMeeting;
}

/** Reads the sample count of a 16 kHz mono 16-bit WAV from its header. */
export function wavSeconds(file: string): number {
    const head = readFileSync(file).subarray(0, 4096);
    let at = 12;
    let bytesPerSecond = 0;
    while (at + 8 <= head.length) {
        const chunk = head.toString("ascii", at, at + 4);
        const size = head.readUInt32LE(at + 4);
        if (chunk === "fmt ") {
            bytesPerSecond = head.readUInt32LE(at + 16);
        } else if (chunk === "data") {
            return bytesPerSecond ? size / bytesPerSecond : 0;
        }

        at += 8 + size + (size % 2);
    }

    throw new Error(`No data chunk in ${file}`);
}

/** The microphone channel of every calibrated piece, placed at its offset on the record's clock. */
async function micOnRecordClock(prepared: Prepared): Promise<Float32Array> {
    const decoded: Array<{ at: number; samples: Float32Array }> = [];
    for (const piece of prepared.pieces) {
        if (piece.channel === null) {
            continue;
        }

        const { pcm } = await decodeTrack(piece, "mic", piece.channel);
        decoded.push({ at: Math.round((piece.offsetMs / 1000) * RATE), samples: pcm.copySamples() });
    }

    const length = Math.max(0, ...decoded.map((one) => one.at + one.samples.length));
    const all = new Float32Array(length);
    for (const one of decoded) {
        all.set(one.samples, one.at);
    }

    return all;
}

async function writeWav(file: string, samples: Float32Array): Promise<void> {
    const part = `${file}.part`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const proc = Bun.spawn(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "f32le",
            "-ar",
            String(RATE),
            "-ac",
            "1",
            "-i",
            "pipe:0",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
            part,
        ],
        { stdin: "pipe", stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(300_000) }
    );
    proc.stdin.write(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    await proc.stdin.end();
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) {
        throw new Error(`ffmpeg exited ${code}: ${stderr.trim()}`);
    }

    renameSync(part, file);
}

/**
 * The room lines of one part of the truth. The ledger says how each line was named, so a `lines.json` written before
 * the parts existed is split too. A line the ledger does not hold came from the record.
 */
export function ownLinesByTruth(id: string): Record<TruthPart, OwnLines["lines"]> {
    const file = benchPath("truth", "ledger.json");
    const ledger = existsSync(file) ? (SafeJSON.parse(readFileSync(file, "utf8")) as TruthLedger) : undefined;
    const truth = ledger ? truthOf(ledger, id) : undefined;
    const { lines } = ownLinesOf(id);
    const of = (part: TruthPart) =>
        lines.filter((line) => {
            const row = truth?.get(line.line);
            return row ? inPart(row, part) : part === "record";
        });
    const [ear, record, oneLine] = TRUTH_PARTS;
    return { [ear]: of(ear), [record]: of(record), [oneLine]: of(oneLine) } as Record<TruthPart, OwnLines["lines"]>;
}

export function ownLinesOf(id: string): OwnLines {
    return SafeJSON.parse(readFileSync(benchPath("own", id, "lines.json"), "utf8")) as OwnLines;
}

export const ownCorpus: Corpus = {
    id: "own",
    licence: "private: the owner's meetings, never in the repository",
    source: "a scratch copy of the meeting store",

    async prepare({ split, minFreeBytes }) {
        if (split !== "test") {
            throw new Error("The own meetings are a final check, never a tuning set: use --split test.");
        }

        requireScratchHome();
        const ledger = readLedger();
        const { meetings, excluded } = await selectRoomMeetings({ roomMinShare: ROOM_MIN_SHARE, ledger });
        let addedBytes = 0;
        for (const meeting of meetings) {
            const lines: OwnLines = {
                id: meeting.id,
                date: meeting.date,
                truth: ledger?.has(meeting.id) ? "ledger" : "record",
                people: meeting.people,
                ...(meeting.maxVoices === undefined ? {} : { maxVoices: meeting.maxVoices }),
                lines: meeting.lines.map((line) => ({
                    line: line.index,
                    person: line.person,
                    fromSec: line.fromSec,
                    toSec: line.toSec,
                    micShare: line.micShare,
                })),
            };
            const file = benchPath("own", meeting.id, "lines.json");
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            writeFileSync(file, SafeJSON.stringify(lines, null, 1), { mode: 0o600 });

            const wav = benchPath("own", meeting.id, "mic.wav");
            const samples = await micOnRecordClock(meeting);
            if (existsSync(wav)) {
                // Another package may have written it. It must be on the same clock, or every line is misplaced.
                const held = wavSeconds(wav);
                if (Math.abs(held - samples.length / RATE) > 0.01) {
                    throw new Error(
                        `${wav} holds ${held.toFixed(3)} s, the record clock needs ${(samples.length / RATE).toFixed(3)} s`
                    );
                }

                continue;
            }

            if (freeBytes() - samples.length * 2 < minFreeBytes) {
                throw new Error(`Refusing to write ${wav}: free disk is under the floor`);
            }

            await writeWav(wav, samples);
            addedBytes += samples.length * 2;
        }

        out.log.info(
            `${meetings.length} own meetings kept (${meetings.map((m) => `${m.id} ${m.lines.length} lines`).join("; ")}), ${excluded.length} records excluded`
        );
        return { addedBytes, items: meetings.length };
    },

    async items(split) {
        const dir = benchPath("own");
        if (split !== "test" || !existsSync(dir)) {
            return [];
        }

        const items: CorpusItem[] = [];
        for (const id of readdirSync(dir).sort()) {
            const wav = join(dir, id, "mic.wav");
            if (!existsSync(join(dir, id, "lines.json")) || !existsSync(wav)) {
                continue;
            }

            const own = ownLinesOf(id);
            items.push({
                id,
                audio: wav,
                // A partial reference: only the truth lines, so it is never scored as a DER.
                reference: own.lines.map((line) => ({ start: line.fromSec, end: line.toSec, speaker: line.person })),
                scored: own.lines.map((line) => ({ start: line.fromSec, end: line.toSec })),
                speakers: own.people,
                split,
                ...(own.maxVoices === undefined ? {} : { bounds: { maxVoices: own.maxVoices } }),
            });
        }

        return items;
    },
};
