import { readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { z } from "zod";
import type { ChatMessage, ChatRecording, ChatSource } from "../types";
import { twitchTagMessage } from "./irc";
import { perRecording } from "./per-recording";
import { twitchReplayPage } from "./twitch-replay";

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
const DAY_BYTES = 256 * 1024 * 1024;

const listSchema = z.object({
    availableLogs: z.array(z.object({ year: z.string(), month: z.string(), day: z.string() })),
});
const daySchema = z.object({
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

    const text = await readResponseTextBounded({ response, maxBytes: DAY_BYTES });

    if (!response.ok) {
        throw new Error(`${new URL(url).host} answered HTTP ${response.status}`);
    }

    return schema.parse(SafeJSON.parse(text, { strict: true }));
}

/** The UTC days a recording touches. */
export function daysOf(startedAt: string, durationSec: number): LogDay[] {
    const days: LogDay[] = [];
    const end = Date.parse(startedAt) + durationSec * 1000;

    for (let at = Date.parse(`${startedAt.slice(0, 10)}T00:00:00Z`); at <= end; at += 86_400_000) {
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

async function loadFrom(host: string, recording: ChatRecording, signal?: AbortSignal): Promise<Loaded> {
    const { vod } = recording;
    const channel = vod.channel.toLowerCase();
    const list = await readLog(`https://${host}/list?channel=${encodeURIComponent(channel)}`, listSchema, signal);

    if (!list) {
        return { ok: false, why: `${host} keeps no log of ${channel}` };
    }

    const kept = new Set(
        list.availableLogs.map((day) => `${Number(day.year)}-${Number(day.month)}-${Number(day.day)}`)
    );
    const days = daysOf(vod.startedAt, vod.durationSec);
    const missing = days.filter(({ year, month, day }) => !kept.has(`${year}-${month}-${day}`));

    if (missing.length > 0) {
        return { ok: false, why: `${host} has no log of ${channel} for ${missing.length} of the recording's days` };
    }

    const samples: ChatMessage[] = [];

    for (const place of SAMPLE_PLACES) {
        samples.push(...(await twitchReplayPage(vod.id, vod.durationSec * place, { signal })));
    }

    if (samples.length === 0) {
        return { ok: false, why: "Twitch gives no message to compare a log with" };
    }

    // The replay names both the time of a message and its second in the recording; their middle gives second 0.
    const origins = samples
        .map((message) => Date.parse(message.sentAt) - message.offsetSec * 1000)
        .sort((a, b) => a - b);
    const originMs = origins[Math.floor(origins.length / 2)];
    const messages = new Map<string, ChatMessage>();

    for (const { year, month, day } of days) {
        const url = `https://${host}/channel/${encodeURIComponent(channel)}/${year}/${month}/${day}?jsonBasic=true`;
        const log = await readLog(url, daySchema, signal);

        for (const line of log?.messages ?? []) {
            const sentAtMs = Date.parse(line.timestamp);
            const message = twitchTagMessage({ tags: line.tags, text: line.text, sentAtMs, originMs });

            if (message && message.offsetSec >= 0 && message.offsetSec <= vod.durationSec) {
                messages.set(message.id, message);
            }
        }
    }

    const found = samples.filter((message) => messages.has(message.id)).length;
    const share = found / samples.length;

    if (share < NEEDED_SHARE) {
        return { ok: false, why: `${host} holds only ${found} of ${samples.length} sampled messages of the replay` };
    }

    const sorted = [...messages.values()].sort((a, b) => a.offsetSec - b.offsetSec);
    const silence = longestSilence(
        sorted.map((message) => message.offsetSec),
        vod.durationSec
    );

    if (silence > HOLE_SEC && sorted.length / vod.durationSec > BUSY_PER_SEC) {
        return { ok: false, why: `${host} has nothing for ${Math.round(silence / 60)} min of a busy chat` };
    }

    return {
        ok: true,
        why: `${host} keeps this channel's chat, and has ${found} of ${samples.length} sampled replay messages`,
        messages: sorted,
    };
}

const load = perRecording(async (recording, signal): Promise<Loaded> => {
    const refusals: string[] = [];

    for (const host of LOG_HOSTS) {
        try {
            const loaded = await loadFrom(host, recording, signal);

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
});

export const twitchLogSource: ChatSource = {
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
