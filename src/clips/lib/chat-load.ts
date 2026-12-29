import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { downloadChat, recordLiveChat } from "@app/video/clips/chat";
import { pickChatSource } from "@app/video/clips/chat-sources";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ChatSourceId } from "@app/video/clips/types";
import { abortableSleep } from "@genesiscz/utils/async";
import { spawnToolDetached } from "@genesiscz/utils/cli/tools";
import { logger } from "@genesiscz/utils/logger";
import { type CandidatesFile, hasOldPlaces } from "./candidates";
import { tasteStamp } from "./moment-taste";
import { openRecording } from "./open-recording";
import { clipsDir } from "./paths";
import { goodChat, isOldReader, isStaleChat, type MadeFromChat, noteChatFile, readRecording } from "./recording";
import { vodKey, vodSourceOf } from "./sites";

/** What is usual in a chat is the hour before; a part of a recording is loaded with that hour. */
export const CHAT_HISTORY_SEC = 3600;
/** A loader writes a chunk every second or two, so an older part file belongs to one that ended. */
const LOADING_MS = 120_000;

export interface ChatPart {
    vod: { id: string; site: string };
    dir: string;
    durationSec: number;
    fromSec: number;
    toSec: number;
}

/**
 * Where the chat of a part of a recording stands, or will stand. A saved whole chat serves every part, but not one with
 * holes: a part that is read again would take its name and pass for the whole.
 */
export function chatPathOf({ vod, dir, durationSec, fromSec, toSec }: ChatPart): string {
    const whole = join(dir, "chat.jsonl");
    const from = Math.max(0, fromSec - CHAT_HISTORY_SEC);
    const hasWhole = existsSync(whole) && !isStaleChat(vod, whole);
    return hasWhole || (from <= 0 && toSec >= durationSec) ? whole : join(dir, `chat-${from}-${toSec}.jsonl`);
}

export interface ChatRange {
    url: string;
    fromSec?: number;
    toSec?: number;
}

/** Names one saved state of a chat file; null when there is none. What is computed from a chat keeps it. */
export function chatStamp(path: string | null): string | null {
    if (!path || !existsSync(path)) {
        return null;
    }

    const { size, mtimeMs } = statSync(path);
    return `${size}:${Math.round(mtimeMs)}`;
}

interface RatedWith extends MadeFromChat {
    /** Null: no chat was there. Absent: an older version did not say. */
    chatStamp?: string | null;
    placesVersion?: number;
}

interface RatedVod {
    id: string;
    site: string;
    chat: string | null;
    streamer: string | null;
}

/**
 * True when moments or curves must be made again: a person chose other things for them, their chat changed, an older reader left holes in it, or Twitch clips
 * stood at their ends. What was made without a chat never waits for a better reader, and nothing of a recording that the
 * site took away is made again.
 */
export function isOutdated(vod: RatedVod, made: RatedWith): boolean {
    if (readRecording(vod.id)?.goneAt) {
        return false;
    }

    const now = chatStamp(goodChat(vod)?.path ?? null);
    // Null: rated without a chat. Absent: an older version did not say, so the address of a chat has to be there.
    const hadChat = made.chatStamp === undefined ? vod.chat !== null : made.chatStamp !== null;
    return (
        (made.tasteStamp !== undefined && made.tasteStamp !== tasteStamp(vod.streamer)) ||
        hasOldPlaces({ site: vod.site, placesVersion: made.placesVersion }) ||
        (now !== null && now !== made.chatStamp) ||
        (hadChat && isOldReader(vod.site, made))
    );
}

export const isCandidatesOutdated = (file: CandidatesFile): boolean => isOutdated(file.vod, file);

/** The keys that a list or a curve keeps, so that the next look knows whether it is still good. */
export function ratedWith(vod: RatedVod): RatedWith {
    const { path = null, ...reader } = goodChat(vod) ?? {};
    return { chatStamp: chatStamp(path), tasteStamp: tasteStamp(vod.streamer), ...reader };
}

function isLoading(path: string): boolean {
    // `.part` is a replay that loads, `.live` a running stream that is written down.
    return [`${path}.part`, `${path}.live`].some(
        (file) => existsSync(file) && Date.now() - statSync(file).mtimeMs < LOADING_MS
    );
}

/** The chat of a stream that runs now is being written down. "Stop all" leaves that alone, and says so. */
export function isLiveChatSaved(): boolean {
    const vods = clipsDir("vods");
    const paths = existsSync(vods) ? readdirSync(vods).map((id) => join(vods, id, "chat.jsonl.live")) : [];
    return paths.some((path) => Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < LOADING_MS);
}

/**
 * The chat of a stream that runs is written down from now on, so it is there when the stream ends. Returns the
 * sentence that says so.
 */
export function recordRunningStream(url: string): string {
    const dir = clipsDir("vods", vodKey(vodSourceOf(url)));
    mkdirSync(dir, { recursive: true });
    const started = startChatLoad(join(dir, "chat.jsonl"), { url });
    return started
        ? "Its chat is recorded from now on, so it is there when the stream ends."
        : "Its chat is already recorded or being recorded.";
}

/**
 * Loads the chat in a process of its own, because Kick serves about one request a second and nobody waits an hour for
 * the first clips. The process rates the moments again when it is done. Answers false when nothing had to start.
 */
export function startChatLoad(path: string, { url, fromSec, toSec }: ChatRange): boolean {
    const source = vodSourceOf(url);
    const isStale = isStaleChat({ id: vodKey(source), site: source.site }, path);

    if ((existsSync(path) && !isStale) || isLoading(path)) {
        return false;
    }

    if (isStale) {
        setAside(path);
    }

    const range = [
        ...(fromSec === undefined ? [] : ["--from", String(fromSec)]),
        ...(toSec === undefined ? [] : ["--to", String(toSec)]),
    ];
    const pid = spawnToolDetached(["clips", "chat", url, ...range], { reparent: true });
    logger.info({ url, path, pid }, "[clips] loading the chat in the background");
    return true;
}

const LOOK_AGAIN_MS = 15_000;
const LONGEST_LOAD_MS = 4 * 3600_000;

/**
 * Tells once that a chat which loads in its own process is saved and the moments are rated with it: then `rated` is
 * newer than the chat. Without that in four hours it stops looking.
 */
export function onceRated(chat: string, rated: string, tell: () => void): void {
    const until = Date.now() + LONGEST_LOAD_MS;
    const timer = setInterval(() => {
        const isDone = existsSync(chat) && existsSync(rated) && statSync(rated).mtimeMs >= statSync(chat).mtimeMs;

        if (isDone) {
            tell();
        }

        if (isDone || Date.now() > until) {
            clearInterval(timer);
        }
    }, LOOK_AGAIN_MS);
    timer.unref();
}

/**
 * Loads the chat of a recording, or of a part and the hour before it. A stopped load goes on where it was. The chat of a
 * stream that still runs is written down whole, until the stream ends.
 */
export async function loadChat({
    url,
    fromSec = 0,
    toSec,
    from: prefer,
    chatFile,
    signal,
}: ChatRange & { from?: ChatSourceId; chatFile?: string; signal?: AbortSignal }): Promise<string> {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        throw new Error("The chat replay of YouTube is not read");
    }

    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);
    const dir = clipsDir("vods", vodKey(source));
    const to = Math.floor(Math.min(toSec ?? vod.durationSec, vod.durationSec));
    const id = vodKey(source);
    const known = { id, site: source.site };
    const output = chatPathOf({ vod: known, dir, durationSec: Math.floor(vod.durationSec), fromSec, toSec: to });

    if (isLoading(output)) {
        throw new Error(`Another process loads this chat now: ${output}.part`);
    }

    mkdirSync(dirname(output), { recursive: true });
    await openRecording(vod, { provider, id, url, signal });

    const from = Math.max(0, fromSec - CHAT_HISTORY_SEC);
    // A running stream is written down whole; a finished one is read only where it is asked for.
    const recording = { vod, file: chatFile, span: vod.live ? undefined : { fromSec: from, toSec: to } };
    const { source: chat } = await pickChatSource(recording, { prefer, signal });
    const note = (file: string, last = to) =>
        noteChatFile(id, { file, reader: chat.id, version: chat.version, fromSec: from, toSec: last });

    if (vod.live) {
        const whole = join(dir, "chat.jsonl");
        const lookUp = () => provider.fetchVod(source.id, signal);

        // The recording keeps a file that has the name, so one of an older reader is moved away first.
        if (isStaleChat(known, whole)) {
            setAside(whole);
        }

        const recorded = await recordLiveChat({ recording, source: chat, output: whole, lookUp, signal });
        note(basename(recorded.output), Math.floor((await provider.fetchVod(source.id, signal)).durationSec));
        return recorded.output;
    }

    // A half loaded chat of an older reader has the same holes, so a new load must not go on from it.
    for (const path of [output, `${output}.part`]) {
        if (isStaleChat(known, path)) {
            setAside(path);
        }
    }

    note(`${basename(output)}.part`);
    await downloadChat({ recording, source: chat, fromSec: from, toSec: to, output, force: false, jobs: 4, signal });
    note(basename(output));
    return output;
}

const LOOK_AT_LOADER_MS = 15_000;

/** The whole chat of a recording is there when this ends. One that another process loads is waited for. */
export async function wholeChat(url: string, signal: AbortSignal): Promise<void> {
    const source = vodSourceOf(url);
    const id = vodKey(source);
    const path = clipsDir("vods", id, "chat.jsonl");

    while (isLoading(path)) {
        await abortableSleep(LOOK_AT_LOADER_MS, signal);
        signal.throwIfAborted();
    }

    if (!existsSync(path) || isStaleChat({ id, site: source.site }, path)) {
        await loadChat({ url, signal });
    }
}

/** Renames a file that must not be used any more. Nobody deletes a chat that may be all there is. */
function setAside(path: string): void {
    const old = Array.from({ length: 100 }, (_, index) => `${path}.old-${index + 1}`).find((name) => !existsSync(name));

    if (old) {
        renameSync(path, old);
        logger.info({ path, old }, "[clips] an older reader saved this chat; it is read again");
    }
}
