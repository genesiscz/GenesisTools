import {
    appendFileSync,
    existsSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { CHAT_SOURCES } from "./chat-sources";
import { publishIfFree, regularFileBytes, writeThenPublish } from "./files";
import { type DownloadProgress, progressCounter } from "./progress";
import { CHAT_SOURCE_IDS, type ChatMessage, type ChatRecording, type ChatSource, type Vod } from "./types";
import { vodPartFileName } from "./vod";

export interface ChatDownloadResult {
    output: string;
    status: "saved" | "exists";
    messages: number;
    bytes: number;
}

const headerSchema = z.object({
    chatOf: z.string(),
    fromSec: z.number(),
    toSec: z.number(),
    source: z.string().optional(),
    version: z.number().optional(),
});
/** What a saved chat was read with. `toSec` is null for a recording of a running stream. */
const recordSchema = z.object({
    chatOf: z.string(),
    fromSec: z.number(),
    toSec: z.number().nullable(),
    source: z.enum(CHAT_SOURCE_IDS),
    version: z.number(),
});
type ChatRecord = z.infer<typeof recordSchema>;
const doneSchema = z.object({ doneToSec: z.number() });

/** `<channel>-<day>-<title>-<VOD id>[-<from>_<to>]-chat.jsonl`, named like the VOD's video. */
export function chatFileName({ vod, fromSec, toSec }: { vod: Vod; fromSec: number; toSec: number }): string {
    const name = vodPartFileName({ vod, fromSec, toSec, playbackDurationSec: vod.durationSec, quality: "chat" });
    return name.replace(/\.mp4$/, ".jsonl");
}

/** The record beside a saved chat, hidden so that the folder shows only chats. */
export function chatRecordPath(output: string): string {
    return join(dirname(output), `.${basename(output)}.source.json`);
}

function readRecord(output: string): ChatRecord | null {
    const path = chatRecordPath(output);

    if (!existsSync(path)) {
        return null;
    }

    const record = recordSchema.safeParse(parseLine(readFileSync(path, "utf8")));
    return record.success ? record.data : null;
}

function writeRecord(output: string, record: ChatRecord): void {
    atomicWriteFileSync(chatRecordPath(output), `${SafeJSON.stringify(record)}\n`);
}

/**
 * The record of a chat whose run was stopped after the chat had its name and before its record had one. The part file is
 * still there then, whole, and its header says the same. A part that is not whole belongs to a later run and says nothing.
 */
function recordFromPart(output: string): ChatRecord | null {
    const part = `${output}.part`;

    if (!existsSync(part)) {
        return null;
    }

    const lines = readFileSync(part, "utf8").trimEnd().split("\n");
    const record = recordSchema.safeParse(parseLine(lines[0]));
    const end = doneSchema.safeParse(parseLine(lines[lines.length - 1]));

    if (!record.success || !end.success || end.data.doneToSec !== record.data.toSec) {
        return null;
    }

    writeRecord(output, record.data);
    rmSync(part, { force: true });
    return record.data;
}

/** True when the same chat and range was saved by a reader that has since been repaired. */
function isFromOlderReader(record: ChatRecord | null, chat: { chatOf: string; fromSec: number; toSec: number | null }) {
    return (
        record !== null &&
        record.chatOf === chat.chatOf &&
        record.fromSec === chat.fromSec &&
        record.toSec === chat.toSec &&
        record.version < CHAT_SOURCES[record.source].version
    );
}

/**
 * The part file is the header line, then each chunk's messages closed by a `doneToSec` line. A run killed in the middle
 * of a write leaves lines after the last closed chunk; they are dropped and that chunk is read again.
 */
function resumePart({ path, header }: { path: string; header: z.infer<typeof headerSchema> }): {
    doneToSec: number;
    messages: string[];
} {
    const fresh = { doneToSec: header.fromSec, messages: [] };

    if (!existsSync(path)) {
        return fresh;
    }

    const [first = "", ...lines] = readFileSync(path, "utf8").split("\n");
    const known = headerSchema.safeParse(parseLine(first));

    if (
        !known.success ||
        known.data.chatOf !== header.chatOf ||
        known.data.fromSec !== header.fromSec ||
        known.data.toSec !== header.toSec
    ) {
        throw new Error(
            `${path} holds a stopped download of another chat or range; move it away or pass another --out`
        );
    }

    // What another source or an older reader saved is not mixed with what this one reads.
    if (known.data.source !== header.source || known.data.version !== header.version) {
        logger.info({ path, saved: known.data.source, now: header.source }, "[video] the chat is read again");
        return fresh;
    }

    let { doneToSec } = fresh;
    let closed = 0;
    const messages: string[] = [];

    for (const line of lines) {
        const done = line.startsWith('{"doneToSec"') ? doneSchema.safeParse(parseLine(line)) : null;

        if (done?.success) {
            doneToSec = done.data.doneToSec;
            closed = messages.length;
        } else {
            messages.push(line);
        }
    }

    return { doneToSec, messages: messages.slice(0, closed) };
}

function parseLine(line: string): unknown {
    try {
        return SafeJSON.parse(line, { strict: true });
    } catch (error) {
        logger.debug({ error }, "Cut line in a chat part file");
        return null;
    }
}

function linesOf(messages: string[]): string {
    return messages.map((line) => `${line}\n`).join("");
}

/** Starts the part file of this run from what an earlier one closed; the messages are on the disk, not held. */
function restartPart({ path, header }: { path: string; header: z.infer<typeof headerSchema> }) {
    const { doneToSec, messages } = resumePart({ path, header });
    const done = linesOf(messages);
    // Replaced in one step: a run stopped here keeps the chunks of the run before.
    atomicWriteFileSync(path, `${SafeJSON.stringify(header)}\n${done}${SafeJSON.stringify({ doneToSec })}\n`);
    return { doneToSec, count: messages.length, bytes: Buffer.byteLength(done) };
}

/** How much is held before it is written out. */
const COPY_CHARS = 1 << 20;

/** The messages of a whole part file, without its header and its `doneToSec` lines, a piece at a time. */
function copyMessages(part: string, path: string): void {
    let batch = "";
    let isHeader = true;
    writeFileSync(path, "");

    for (const line of readLinesSync(part)) {
        if (!isHeader && line && !line.startsWith('{"doneToSec"')) {
            batch += `${line}\n`;
        }

        isHeader = false;

        if (batch.length >= COPY_CHARS) {
            appendFileSync(path, batch);
            batch = "";
        }
    }

    appendFileSync(path, batch);
}

/** Saves the chat of `fromSec`..`toSec` as one JSON line per message. A stopped run continues at its last saved chunk. */
export async function downloadChat({
    recording,
    source,
    fromSec,
    toSec,
    output,
    force,
    jobs,
    signal,
    onProgress,
}: {
    recording: ChatRecording;
    source: ChatSource;
    fromSec: number;
    toSec: number;
    output: string;
    force: boolean;
    jobs: number;
    signal?: AbortSignal;
    onProgress?: (progress: DownloadProgress) => void;
}): Promise<ChatDownloadResult> {
    const { vod } = recording;
    const chat = { chatOf: `${vod.provider}:${vod.id}`, fromSec, toSec };
    const header = { ...chat, source: source.id, version: source.version };
    const present = force ? 0 : regularFileBytes(output);
    const isStale = present > 0 && isFromOlderReader(readRecord(output) ?? recordFromPart(output), chat);

    if (present > 0 && !isStale) {
        const messages = readFileSync(output, "utf8").split("\n").filter(Boolean).length;
        return { output, status: "exists", messages, bytes: present };
    }

    const part = `${output}.part`;
    const saved = restartPart({ path: part, header });
    let messages = saved.count;

    const chunks: Array<{ fromSec: number; toSec: number }> = [];

    for (let at = saved.doneToSec; at < toSec; at += source.stretchSec) {
        chunks.push({ fromSec: at, toSec: Math.min(toSec, at + source.stretchSec) });
    }

    const progress = progressCounter({
        unit: "chat seconds",
        total: Math.round(toSec - fromSec),
        resumed: Math.round(saved.doneToSec - fromSec),
        resumedBytes: saved.bytes,
        report: onProgress,
    });
    // Chunks end in any order; the file grows only by the next one, so its end always names all that is saved.
    const waiting = new Map<number, ChatMessage[]>();
    let next = 0;

    await mapPool({
        items: chunks,
        jobs: Math.min(jobs, source.jobs),
        signal,
        task: async (chunk, index) => {
            waiting.set(index, await source.read({ recording, ...chunk, signal }));

            for (let ready = waiting.get(next); ready; ready = waiting.get(next)) {
                const lines = ready.map((message) => SafeJSON.stringify(message));
                const text = linesOf(lines);
                const { fromSec: chunkFrom, toSec: chunkTo } = chunks[next];
                appendFileSync(part, `${text}${SafeJSON.stringify({ doneToSec: chunkTo })}\n`);
                messages += lines.length;
                progress.add(Math.round(chunkTo - chunkFrom), Buffer.byteLength(text));
                waiting.delete(next);
                next++;
            }
        },
    });
    signal?.throwIfAborted();

    const status = await writeThenPublish({
        output,
        force: force || isStale,
        write: async (path) => copyMessages(part, path),
    });

    if (status === "saved") {
        writeRecord(output, header);
    }

    rmSync(part, { force: true });
    logger.debug({ vod: vod.id, output, fromSec, toSec, messages, status }, "Chat saved");
    return { output, status, messages, bytes: statSync(output).size };
}

/** How often a running recording is written down. */
const LIVE_STRETCH_SEC = 30;

/** The saved lines of a stopped recording; a line cut off in the middle of a write is removed from the file. */
function resumeLive(live: string): string[] {
    if (!existsSync(live)) {
        return [];
    }

    const saved = readFileSync(live);
    const end = saved.lastIndexOf("\n") + 1;

    if (end < saved.length) {
        truncateSync(live, end);
    }

    return saved.toString("utf8", 0, end).split("\n").filter(Boolean);
}

/**
 * Writes the chat of a running stream into `<output>.live` while it runs, and names it `output` when the stream ends.
 * A run started again goes on after the last message it saved; the source fills what it did not see from the replay.
 */
export async function recordLiveChat({
    recording,
    source,
    output,
    force = false,
    lookUp,
    signal,
    onProgress,
}: {
    recording: ChatRecording;
    source: ChatSource;
    output: string;
    force?: boolean;
    /** Whether the stream still runs, and how long its recording is by now. */
    lookUp: () => Promise<{ live: boolean; durationSec: number }>;
    signal?: AbortSignal;
    onProgress?: (progress: { doneToSec: number; messages: number }) => void;
}): Promise<ChatDownloadResult> {
    const present = force ? 0 : regularFileBytes(output);

    if (present > 0) {
        const messages = readFileSync(output, "utf8").split("\n").filter(Boolean).length;
        return { output, status: "exists", messages, bytes: present };
    }

    const live = `${output}.live`;
    const { vod } = recording;
    const chat = { chatOf: `${vod.provider}:${vod.id}`, fromSec: 0, toSec: null };
    const known = readRecord(live);

    // Looked at before anything is read or cut: the saved lines of one stream never get those of another.
    if (known && known.chatOf !== chat.chatOf && regularFileBytes(live) > 0) {
        throw new Error(`${live} holds the chat of another recording; move it away or pass another --out`);
    }

    const isStale = isFromOlderReader(known, chat);
    const seen = new Set<string>();
    let doneToSec = 0;

    for (const line of resumeLive(live)) {
        const known = liveLineSchema.safeParse(parseLine(line));

        if (known.success) {
            seen.add(known.data.id);
            doneToSec = Math.max(doneToSec, known.data.offsetSec);
        }
    }

    // What an older reader saved stays, and the whole stretch is read again to fill what it missed.
    if (isStale) {
        doneToSec = 0;
    }

    const record = { ...chat, source: source.id, version: source.version };

    // Before the first line, so no run stopped at any point leaves lines that nobody can name. A stale record stays
    // until everything is read again, so a stopped run reads it all once more.
    if (!isStale) {
        writeRecord(live, record);
    }

    for (;;) {
        const now = await lookUp();
        const toSec = doneToSec + LIVE_STRETCH_SEC;
        const fresh = (await source.read({ recording, fromSec: doneToSec, toSec, signal })).filter(
            (message) => !seen.has(message.id)
        );

        for (const message of fresh) {
            seen.add(message.id);
        }

        appendFileSync(live, linesOf(fresh.map((message) => SafeJSON.stringify(message))));

        // A quiet stretch writes nothing; the time still says that somebody is recording this stream.
        const writtenAt = new Date();
        utimesSync(live, writtenAt, writtenAt);
        doneToSec = toSec;
        onProgress?.({ doneToSec, messages: seen.size });

        // A run that joined late is behind the stream, so an ended stream is read up to its end.
        if (!now.live && doneToSec >= now.durationSec) {
            break;
        }
    }

    if (isStale) {
        // The messages read again stand after the later ones, so the lines are put back in order.
        const at = (line: string) => liveLineSchema.safeParse(parseLine(line)).data?.offsetSec ?? 0;
        atomicWriteFileSync(live, linesOf(resumeLive(live).sort((a, b) => at(a) - at(b))));
    }

    // A recording takes hours, so whether the name is free is asked again in the step that takes it.
    if (force) {
        renameSync(live, output);
    } else if (publishIfFree(live, output) === "exists") {
        logger.warn({ vod: vod.id, output, live }, "[video] a file took the name while the chat was recorded");
        const messages = readFileSync(output, "utf8").split("\n").filter(Boolean).length;
        return { output, status: "exists", messages, bytes: statSync(output).size };
    }

    // The record is of the file that this run published, so it comes after it.
    writeRecord(output, record);
    rmSync(live, { force: true });
    rmSync(chatRecordPath(live), { force: true });
    return { output, status: "saved", messages: seen.size, bytes: statSync(output).size };
}

const liveLineSchema = z.object({ id: z.string(), offsetSec: z.number() });
