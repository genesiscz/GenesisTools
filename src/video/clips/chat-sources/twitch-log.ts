import { readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { z } from "zod";
import type { ChatMessage, ChatRecording, ChatSource } from "../types";
import { twitchTagMessage } from "./irc";
import { perRecording } from "./per-recording";
import { type TwitchPacing, twitchReplayPage } from "./twitch-replay";

/** Public log services that Chatterino users know, each with a rustlog API; only listed channels are kept there. */
export const LOG_HOSTS = ["logs.ivr.fi", "logs.spanix.team", "logs.zonian.dev"] as const;
/** Where in a recording a page of the replay is compared with the log. */
const SAMPLE_PLACES = [0.1, 0.3, 0.5, 0.7, 0.9];
/** A log that holds fewer of the replay's messages than this has holes and is not used. */
const NEEDED_SHARE = 0.98;
/** A busy chat is not silent this long; a log that is, stopped writing for a while. */
const HOLE_SEC = 600;
const BUSY_PER_SEC = 0.2;
const TIMEOUT_MS = 120_000;
/** One request asks for this much time: a day of a large channel is 70 MB. */
const STRETCH_MS = 6 * 3_600_000;
const STRETCH_BYTES = 256 * 1024 * 1024;
/** Read around the asked stretch: a recording's start is known to some seconds, and a page of the replay reaches on. */
const EDGE_MS = 120_000;

const listSchema = z.object({
    availableLogs: z.array(z.object({ year: z.string(), month: z.string(), day: z.string() })),
});
const logSchema = z.object({
    messages: z.array(
        z.object({
            text: z.string(),
            timestamp: z.string(),
            tags: z.record(z.string(), z.string()).default({}),
        })
    ),
});

interface LogDay {
    year: number;
    month: number;
    day: number;
}

async function readLog<T>(url: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T | null> {
    const response = await fetch(url, { signal: loadSignal(signal, TIMEOUT_MS) });

    if (response.status === 404) {
        await response.body?.cancel();
        return null;
    }

    const text = await readResponseTextBounded({ response, maxBytes: STRETCH_BYTES });

    if (!response.ok) {
        throw new Error(`${new URL(url).host} answered HTTP ${response.status}`);
    }

    return schema.parse(SafeJSON.parse(text, { strict: true }));
}

/** The UTC days a recording touches. */
export function daysOf(startedAt: string, durationSec: number): LogDay[] {
    const days: LogDay[] = [];
    const end = Date.parse(startedAt) + durationSec * 1000;

    for (let at = Date.parse(`${startedAt.slice(0, 10)}T00:00:00Z`); at < end; at += 86_400_000) {
        const date = new Date(at);
        days.push({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() });
    }

    return days;
}

/** The longest stretch of the recording without a message. */
export function longestSilence(offsets: readonly number[], durationSec: number): number {
    let longest = 0;
    let last = 0;

    for (const offset of [...offsets, durationSec]) {
        longest = Math.max(longest, offset - last);
        last = offset;
    }

    return longest;
}

type Loaded = { ok: true; why: string; messages: ChatMessage[] } | { ok: false; why: string };

async function loadFrom(
    host: string,
    recording: ChatRecording,
    { signal, ...pacing }: TwitchPacing & { signal?: AbortSignal }
): Promise<Loaded> {
    const { vod } = recording;
    // Only the messages of the asked stretch are loaded and checked.
    const { fromSec, toSec } = recording.span ?? { fromSec: 0, toSec: vod.durationSec };
    const lengthSec = toSec - fromSec;
    const startMs = Date.parse(vod.startedAt);
    const fromMs = startMs + fromSec * 1000 - EDGE_MS;
    const toMs = startMs + toSec * 1000 + EDGE_MS;
    const channel = vod.channel.toLowerCase();
    const list = await readLog(`https://${host}/list?channel=${encodeURIComponent(channel)}`, listSchema, signal);

    if (!list) {
        return { ok: false, why: `${host} keeps no log of ${channel}` };
    }

    const kept = new Set(
        list.availableLogs.map((day) => `${Number(day.year)}-${Number(day.month)}-${Number(day.day)}`)
    );
    const days = daysOf(new Date(startMs + fromSec * 1000).toISOString(), lengthSec);
    const missing = days.filter(({ year, month, day }) => !kept.has(`${year}-${month}-${day}`));

    if (missing.length > 0) {
        return { ok: false, why: `${host} has no log of ${channel} for ${missing.length} of the days asked for` };
    }

    const pages: ChatMessage[] = [];

    for (const place of SAMPLE_PLACES) {
        pages.push(...(await twitchReplayPage(vod.id, fromSec + lengthSec * place, { ...pacing, signal })));
    }

    // A page near the end of a short stretch can reach further than what is loaded.
    const samples = pages.filter(({ sentAt }) => Date.parse(sentAt) >= fromMs && Date.parse(sentAt) <= toMs);

    if (samples.length === 0) {
        return { ok: false, why: "Twitch gives no message to compare a log with" };
    }

    // The replay names both the time of a message and its second in the recording; their middle gives second 0.
    const origins = samples
        .map((message) => Date.parse(message.sentAt) - message.offsetSec * 1000)
        .sort((a, b) => a - b);
    const originMs = origins[Math.floor(origins.length / 2)];
    const messages = new Map<string, ChatMessage>();
    const wanted = new Set(samples.map((message) => message.id));
    const seen = new Set<string>();

    for (let at = fromMs; at < toMs; at += STRETCH_MS) {
        const url = new URL(`https://${host}/channel/${encodeURIComponent(channel)}`);
        url.searchParams.set("from", new Date(at).toISOString());
        url.searchParams.set("to", new Date(Math.min(at + STRETCH_MS, toMs)).toISOString());
        url.searchParams.set("jsonBasic", "true");
        // It answers 404 for a stretch in which nobody wrote.
        const log = await readLog(url.href, logSchema, signal);

        for (const line of log?.messages ?? []) {
            const sentAtMs = Date.parse(line.timestamp);
            const message = twitchTagMessage({ tags: line.tags, text: line.text, sentAtMs, originMs });

            if (!message) {
                continue;
            }

            if (wanted.has(message.id)) {
                seen.add(message.id);
            }

            if (message.offsetSec >= fromSec && message.offsetSec <= toSec) {
                messages.set(message.id, message);
            }
        }
    }

    const found = samples.filter((message) => seen.has(message.id)).length;
    const share = found / samples.length;

    if (share < NEEDED_SHARE) {
        return { ok: false, why: `${host} holds only ${found} of ${samples.length} sampled messages of the replay` };
    }

    const sorted = [...messages.values()].sort((a, b) => a.offsetSec - b.offsetSec);
    const silence = longestSilence(
        sorted.map((message) => message.offsetSec - fromSec),
        lengthSec
    );

    if (silence > HOLE_SEC && sorted.length / lengthSec > BUSY_PER_SEC) {
        return { ok: false, why: `${host} has nothing for ${Math.round(silence / 60)} min of a busy chat` };
    }

    return {
        ok: true,
        why: `${host} keeps this channel's chat, and has ${found} of ${samples.length} sampled replay messages`,
        messages: sorted,
    };
}

async function loadFromAny(recording: ChatRecording, pacing: TwitchPacing, signal?: AbortSignal): Promise<Loaded> {
    const refusals: string[] = [];

    for (const host of LOG_HOSTS) {
        try {
            const loaded = await loadFrom(host, recording, { ...pacing, signal });

            if (loaded.ok) {
                return loaded;
            }

            refusals.push(loaded.why);
        } catch (error) {
            signal?.throwIfAborted();
            logger.debug({ error, host }, "[video] a chat log service cannot be read");
            refusals.push(`${host} cannot be read`);
        }
    }

    return { ok: false, why: refusals.join("; ") };
}

/** `pacing`: what a test replaces in the replay requests that the log is compared with. */
export function twitchLogReader(pacing: TwitchPacing = {}): ChatSource {
    const load = perRecording((recording, signal) => loadFromAny(recording, pacing, signal));

    return {
        id: "twitch-log",
        title: "Public chat log",
        kind: "log",
        version: 1,
        speed: 60,
        stretchSec: 3600,
        jobs: 4,
        async can(recording, signal) {
            if (recording.vod.provider !== "twitch") {
                return { ok: false, why: "The log services keep Twitch chat only" };
            }

            if (recording.vod.live) {
                return { ok: false, why: "The stream still runs, so no log of it is complete" };
            }

            const { ok, why } = await load(recording, signal);
            return { ok, why };
        },
        async read({ recording, fromSec, toSec, signal }) {
            const loaded = await load(recording, signal);

            if (!loaded.ok) {
                throw new Error(loaded.why);
            }

            return loaded.messages.filter((message) => message.offsetSec >= fromSec && message.offsetSec < toSec);
        },
    };
}

export const twitchLogSource = twitchLogReader();
