import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Browser } from "@genesiscz/utils/browser";
import { copyToClipboard } from "@genesiscz/utils/clipboard";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { ClipChannel } from "../channels";
import { checkMovie } from "../check-clip";
import { clipDir } from "../paths";
import { readClipFile } from "./clip-file";
import { fetchPublisher, type PublisherHttp, TokenRefusedError } from "./http";
import { armPlanTask, disarmPlanTask, readClock, startClock } from "./plan-task";
import { PUBLISHERS } from "./registry";
import type { Platform, Publisher, PublisherContext, PublisherHost } from "./types";
import { freshToken, openVault, type PublisherVault } from "./vault";

/** Everything that reaches outside; tests pass a fake site, a fake Mac and a vault in memory. */
export interface PostingDeps {
    publishers: readonly Publisher[];
    http: PublisherHttp;
    host: PublisherHost;
    vault: () => Promise<PublisherVault>;
    check: typeof checkMovie;
    readFile: typeof readClipFile;
    /** A picture of the frame that stands for the clip, 540 px wide unless asked. */
    picture: (input: {
        clipId: string;
        movie: string;
        atSec: number;
        signal: AbortSignal;
        width?: number;
    }) => Promise<string>;
    /** Starts and ends the look for planned posts (a task of tools daemon). */
    arm: () => Promise<void>;
    disarm: () => Promise<void>;
    /** Whether the clock of the posts can run, and the person's "Start it". */
    clock: {
        read: () => Promise<{ daemon: boolean; armed: boolean }>;
        start: () => Promise<void>;
    };
}

const liveHost: PublisherHost = {
    async openUrl(url) {
        const result = await Browser.open(url);

        if (!result.success) {
            // The address of a login carries its state, so it is not repeated here.
            throw new Error(`The browser did not open (${result.error ?? "unknown error"})`);
        }
    },
    copyText: (text) => copyToClipboard(text, { silent: true }),
    async showFile(path) {
        const command = process.platform === "darwin" ? ["open", "-R", path] : ["xdg-open", dirname(path)];
        await runVideoCommand({ command, timeoutMs: 15_000 });
    },
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
    now: () => Date.now(),
};

async function coverPicture(input: Parameters<PostingDeps["picture"]>[0]): Promise<string> {
    const { clipId, movie, atSec, signal, width = 540 } = input;
    const path = join(clipDir(clipId), "posts", `${parse(movie).name}-${Math.round(atSec * 1000)}-${width}.jpg`);

    if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        const at = ["-ss", String(atSec), "-i", movie, "-frames:v", "1", "-vf", `scale=${width}:-2`, "-y", path];
        await runVideoCommand({ command: ["ffmpeg", "-v", "error", "-nostdin", ...at], signal, timeoutMs: 30_000 });
    }

    return path;
}

export const LIVE_POSTING: PostingDeps = {
    publishers: PUBLISHERS,
    http: fetchPublisher,
    host: liveHost,
    vault: openVault,
    check: checkMovie,
    readFile: readClipFile,
    picture: coverPicture,
    arm: armPlanTask,
    disarm: disarmPlanTask,
    clock: { read: readClock, start: startClock },
};

export async function openContext({
    deps,
    publisher,
    channel,
    platform,
    signal,
    say = () => {},
}: {
    deps: PostingDeps;
    publisher: Publisher;
    channel: ClipChannel;
    platform: Platform;
    signal: AbortSignal;
    say?: (message: string) => void;
}): Promise<PublisherContext> {
    const { http, host } = deps;
    const saved = channel.accounts.find((account) => account.platform === platform)?.connection;
    const place = { publisher: publisher.id, channelId: channel.id, platform };
    const vault = publisher.connectMethods.length > 0 ? await deps.vault() : null;
    return {
        http,
        host,
        signal,
        say,
        account: saved?.publisher === publisher.id ? saved : null,
        async withToken(call) {
            if (!vault) {
                throw new Error(`${publisher.title} has no login`);
            }

            const ask = { vault, publisher, place, http, now: host.now };
            const token = await freshToken(ask);

            try {
                return await call(token);
            } catch (error) {
                if (!(error instanceof TokenRefusedError)) {
                    throw error;
                }

                return call(await freshToken({ ...ask, refused: token }));
            }
        },
    };
}
