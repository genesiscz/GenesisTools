import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatMessage, ChatRecording, ChatSource, Vod } from "../types";
import { perRecording } from "./per-recording";

/** Chatterino's own folder; its logs are off until a person switches them on. */
export function chatterinoLogRoot(home = homedir()): string {
    return join(home, "Library", "Application Support", "chatterino", "Logs");
}

/** The share of a recording that the logging sessions must cover. */
const NEEDED_COVER = 0.95;

const pad = (value: number) => String(value).padStart(2, "0");
const localDay = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;

function platformDir(vod: Vod): string {
    return vod.provider === "kick" ? "Kick" : "Twitch";
}

function logFiles(vod: Vod, root: string): Array<{ day: string; path: string }> {
    const channel = vod.channel.toLowerCase();
    const folder = join(root, platformDir(vod), "Channels", channel);
    const start = new Date(vod.startedAt);
    const end = start.getTime() + vod.durationSec * 1000;
    const files: Array<{ day: string; path: string }> = [];

    for (let at = new Date(start.getFullYear(), start.getMonth(), start.getDate()); at.getTime() < end; ) {
        const day = localDay(at);
        files.push({ day, path: join(folder, `${channel}-${day}.log`) });
        at.setDate(at.getDate() + 1);
    }

    return files;
}

export interface LogRead {
    messages: ChatMessage[];
    /** Stretches, in milliseconds of the clock, during which Chatterino wrote. */
    sessions: Array<{ from: number; to: number }>;
}

/**
 * Chatterino writes `[HH:mm:ss] name: text` in local time, one file a day, with `# Start logging at …` and
 * `# Stop logging at …` around each session (`LoggingChannel.cpp`). Only the default time format is read.
 */
export function readChatterinoLog(
    content: string,
    day: string,
    originMs: number,
    /** Which messages are made, by their second of the recording; the sessions are read in any case. */
    keep: (offsetSec: number) => boolean = () => true
): LogRead {
    const messages: ChatMessage[] = [];
    const sessions: LogRead["sessions"] = [];
    let open: number | null = null;
    let last = 0;
    const timeOf = (clock: string) => new Date(`${day}T${clock}`).getTime();

    for (const [index, line] of content.split("\n").entries()) {
        const marker = /^# (Start|Stop) logging at \d{4}-\d\d-\d\d (\d\d:\d\d:\d\d)/.exec(line);

        if (marker) {
            const at = timeOf(marker[2]);

            if (marker[1] === "Start") {
                open ??= at;
            } else if (open !== null) {
                sessions.push({ from: open, to: at });
                open = null;
            }

            last = at;
            continue;
        }

        const row = /^\[(\d\d:\d\d:\d\d)\] (.*)$/.exec(line);

        if (!row) {
            continue;
        }

        const sentAtMs = timeOf(row[1]);
        last = sentAtMs;
        const offsetSec = Math.round((sentAtMs - originMs) / 1000);

        if (!keep(offsetSec)) {
            continue;
        }

        // A name with a shown name in front of it (`Šárka sarka: …`) keeps the login.
        const said = /^(?:\S+ )?([A-Za-z0-9_]+): (.*)$/.exec(row[2]);
        messages.push({
            id: `chatterino:${day}:${index}`,
            offsetSec,
            sentAt: new Date(sentAtMs).toISOString(),
            type: "message",
            user: said ? { id: said[1].toLowerCase(), name: said[1] } : null,
            text: said ? said[2] : row[2],
            emotes: [],
        });
    }

    if (open !== null) {
        sessions.push({ from: open, to: last });
    }

    return { messages, sessions };
}

export function chatterinoSource(root = chatterinoLogRoot()): ChatSource {
    function readLogs({ vod }: ChatRecording, keep: (offsetSec: number) => boolean): LogRead {
        const originMs = Date.parse(vod.startedAt);
        const all: LogRead = { messages: [], sessions: [] };

        for (const { day, path } of logFiles(vod, root)) {
            if (!existsSync(path)) {
                continue;
            }

            const read = readChatterinoLog(readFileSync(path, "utf8"), day, originMs, keep);
            all.messages.push(...read.messages);
            all.sessions.push(...read.sessions);
        }

        return all;
    }

    const load = perRecording(async (recording: ChatRecording) => {
        const { fromSec, toSec } = recording.span ?? { fromSec: 0, toSec: recording.vod.durationSec };
        return readLogs(recording, (at) => at >= fromSec && at <= toSec).messages;
    });

    return {
        id: "chatterino",
        title: "Chatterino's log",
        kind: "log",
        version: 1,
        speed: 80,
        stretchSec: 3600,
        jobs: 4,
        async can(recording) {
            const { vod } = recording;

            if (!logFiles(vod, root).some(({ path }) => existsSync(path))) {
                return { ok: false, why: `Chatterino keeps no log of ${vod.channel} for that day on this Mac` };
            }

            const originMs = Date.parse(vod.startedAt);
            const endMs = originMs + vod.durationSec * 1000;
            // Only the sessions are needed to say how much was logged, so no message is made.
            const covered = readLogs(recording, () => false).sessions.reduce(
                (sum, session) => sum + Math.max(0, Math.min(endMs, session.to) - Math.max(originMs, session.from)),
                0
            );
            const share = covered / (vod.durationSec * 1000);
            const percent = Math.round(share * 100);
            return share >= NEEDED_COVER
                ? { ok: true, why: `Chatterino logged ${percent}% of the recording on this Mac` }
                : { ok: false, why: `Chatterino logged only ${percent}% of the recording` };
        },
        async read({ recording, fromSec, toSec }) {
            const messages = await load(recording);
            return messages.filter((message) => message.offsetSec >= fromSec && message.offsetSec < toSec);
        },
    };
}
