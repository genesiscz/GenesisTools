import {
    appendFileSync,
    existsSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { mapPool } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { regularFileBytes, writeThenPublish } from "./files";
import { type DownloadProgress, progressCounter } from "./progress";
import type { ChatMessage, ChatRecording, ChatSource, Vod } from "./types";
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
});
const doneSchema = z.object({ doneToSec: z.number() });

/** `<channel>-<day>-<title>-<VOD id>[-<from>_<to>]-chat.jsonl`, named like the VOD's video. */
export function chatFileName({ vod, fromSec, toSec }: { vod: Vod; fromSec: number; toSec: number }): string {
    const name = vodPartFileName({ vod, fromSec, toSec, playbackDurationSec: vod.durationSec, quality: "chat" });
    return name.replace(/\.mp4$/, ".jsonl");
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

    if (!known.success || SafeJSON.stringify(known.data) !== SafeJSON.stringify(header)) {
        throw new Error(
            `${path} holds a stopped download of another chat or range; move it away or pass another --out`
        );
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
    const present = force ? 0 : regularFileBytes(output);

    if (present > 0) {
        const messages = readFileSync(output, "utf8").split("\n").filter(Boolean).length;
        return { output, status: "exists", messages, bytes: present };
    }

    const { vod } = recording;
    const part = `${output}.part`;
    const header = { chatOf: `${vod.provider}:${vod.id}`, fromSec, toSec };
    const saved = resumePart({ path: part, header });
    const messages = saved.messages;
    const done = linesOf(messages);
    writeFileSync(
        part,
        `${SafeJSON.stringify(header)}\n${done}${SafeJSON.stringify({ doneToSec: saved.doneToSec })}\n`
    );

    const chunks: Array<{ fromSec: number; toSec: number }> = [];

    for (let at = saved.doneToSec; at < toSec; at += source.stretchSec) {
        chunks.push({ fromSec: at, toSec: Math.min(toSec, at + source.stretchSec) });
    }

    const progress = progressCounter({
        unit: "chat seconds",
        total: Math.round(toSec - fromSec),
        resumed: Math.round(saved.doneToSec - fromSec),
        resumedBytes: Buffer.byteLength(done),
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
                messages.push(...lines);
                progress.add(Math.round(chunkTo - chunkFrom), Buffer.byteLength(text));
                waiting.delete(next);
                next++;
            }
        },
    });
    signal?.throwIfAborted();

    const status = await writeThenPublish({
        output,
        force,
        write: async (path) => {
            writeFileSync(path, linesOf(messages));
        },
    });
    rmSync(part, { force: true });
    logger.debug({ vod: vod.id, output, fromSec, toSec, messages: messages.length, status }, "Chat saved");
    return { output, status, messages: messages.length, bytes: statSync(output).size };
}

/** How often a running recording is written down. */
const LIVE_STRETCH_SEC = 30;

/**
 * Writes the chat of a running stream into `<output>.live` while it runs, and names it `output` when the stream ends.
 * A run started again goes on after the last message it saved; the source fills what it did not see from the replay.
 */
export async function recordLiveChat({
    recording,
    source,
    output,
    isLive,
    signal,
    onProgress,
}: {
    recording: ChatRecording;
    source: ChatSource;
    output: string;
    isLive: () => Promise<boolean>;
    signal?: AbortSignal;
    onProgress?: (progress: { doneToSec: number; messages: number }) => void;
}): Promise<{ output: string; messages: number }> {
    const live = `${output}.live`;
    const lines = existsSync(live) ? readFileSync(live, "utf8").split("\n").filter(Boolean) : [];
    const seen = new Set<string>();
    let doneToSec = 0;

    for (const line of lines) {
        const message = parseLine(line);
        const known = liveLineSchema.safeParse(message);

        if (known.success) {
            seen.add(known.data.id);
            doneToSec = Math.max(doneToSec, known.data.offsetSec);
        }
    }

    for (;;) {
        const running = await isLive();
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

        // The stretch after the end of the stream was read too, so nothing is left.
        if (!running) {
            break;
        }
    }

    renameSync(live, output);
    return { output, messages: seen.size };
}

const liveLineSchema = z.object({ id: z.string(), offsetSec: z.number() });
