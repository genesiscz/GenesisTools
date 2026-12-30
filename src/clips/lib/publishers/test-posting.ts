import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { type ClipChannel, saveChannels } from "../channels";
import { saveClip } from "../clip";
import { clipDir, clipsDir } from "../paths";
import type { PostingDeps } from "./deps";
import { FakeSites } from "./fake-sites";
import { fetchPublisher, PublisherError } from "./http";
import { createInstagram } from "./instagram";
import { createManual } from "./manual";
import { createTikTok } from "./tiktok";
import type { ClipFile } from "./types";
import { createX } from "./x";
import { createYouTube } from "./youtube";

export const CLIP_ID = "streamer-a-moment-1";
export const CHANNEL_ID = "mixed-one";

/** A clip with a finished movie of invented bytes, and a channel, below `GENESIS_TOOLS_HOME`. */
export function saveTestClip(movieBytes: number): string {
    const dir = clipDir(CLIP_ID);
    mkdirSync(join(dir, "exports"), { recursive: true });
    const movie = join(dir, "exports", "final.mp4");
    // A file of zeros that takes no room on the disk: hundreds of cells make one of 20 MB each.
    writeFileSync(movie, "");
    truncateSync(movie, movieBytes);
    saveClip({
        version: 1,
        id: CLIP_ID,
        title: "The close call",
        streamer: "streamer-a",
        language: "en",
        movie: join(dir, "movie.mp4"),
        durationSec: 30,
        source: { site: "twitch", url: "https://example.com/v/1", fromSec: 100, toSec: 130, chat: null },
        candidateId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
    });
    const accounts: ClipChannel["accounts"] = [
        { platform: "tiktok", url: "https://www.tiktok.com/@mixed.one" },
        { platform: "instagram", url: "https://www.instagram.com/mixed.reels/" },
        { platform: "youtube", url: "https://www.youtube.com/@mixed.clips" },
        { platform: "x", url: "https://x.com/mixed_x" },
    ];
    saveChannels({
        version: 1,
        channels: [{ id: CHANNEL_ID, name: "Mixed one", scope: { kind: "mixed" }, accounts }],
        publications: [],
    });
    return movie;
}

export class FakeMac {
    readonly opened: string[] = [];
    readonly shown: string[] = [];
    copied = "";
    slept = 0;
    armed = 0;
    disarmed = 0;
    /** tools daemon runs. */
    daemon = true;
    /** Added to the clock, so a test can let a login end. */
    later = 0;
}

export interface TestPosting {
    sites: FakeSites;
    mac: FakeMac;
    /** The vault of the test: the only place where a token may be. */
    secrets: Map<string, string>;
    deps: PostingDeps;
}

/** What a test and its service process share: the sites, the logins, the clock and the network. */
export interface SharedWorld {
    base: string;
    vaultFile: string;
    /** Milliseconds added to the clock. */
    clockFile: string;
    /** While this file is there, no call reaches a site. */
    offlineFile: string;
}

const readVault = (path: string): Record<string, string> =>
    existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) : {};

/** The part of an upload in the tests that play many posts: a film of two parts is then a few thousand bytes, not 20 MB. */
export const SMALL_PART_BYTES = 1000;

export function fakePosting(
    file: Partial<ClipFile> = {},
    world?: SharedWorld,
    remote?: string,
    /** Unset: the part sizes of the real sites. */
    partBytes?: number
): TestPosting {
    const sites = new FakeSites(remote);
    const mac = new FakeMac();
    const secrets = new Map<string, string>();
    const deps: PostingDeps = {
        publishers: [
            createTikTok(sites.tiktokEndpoints, partBytes),
            createInstagram(sites.instagramEndpoints, 0),
            createYouTube(sites.youtubeEndpoints, partBytes),
            createX(sites.xEndpoints, 0, partBytes),
            createManual(),
        ],
        http: async (ask) => {
            if (world && existsSync(world.offlineFile)) {
                throw new PublisherError(`${ask.what}: the connection was cut`, "resume", "network");
            }

            return fetchPublisher(ask);
        },
        host: {
            async openUrl(url) {
                mac.opened.push(url);

                // The fake site signs in at once and sends the "browser" back to the waiting tool.
                if (url.startsWith("http://127.0.0.1")) {
                    await fetch(url);
                }
            },
            copyText: async (text) => {
                mac.copied = text;
            },
            showFile: async (path) => {
                mac.shown.push(path);
            },
            sleep: async (ms, signal) => {
                signal.throwIfAborted();
                mac.slept += ms;
            },
            now: () =>
                Date.now() +
                (world && existsSync(world.clockFile) ? Number(readFileSync(world.clockFile, "utf8")) : mac.later),
        },
        vault: async () => {
            const load = () => (world ? new Map(Object.entries(readVault(world.vaultFile))) : secrets);
            const keep = (map: Map<string, string>) => {
                if (world) {
                    writeFileSync(world.vaultFile, SafeJSON.stringify(Object.fromEntries(map)));
                }
            };
            return {
                get: async (path) => load().get(path),
                set: async (path, value) => {
                    const map = load();
                    map.set(path, value);
                    keep(map);
                    return { type: "secure" as const, path };
                },
                delete: async (path) => {
                    const map = load();
                    const had = map.delete(path);
                    keep(map);
                    return had;
                },
            };
        },
        check: async ({ movie, channel }) => ({
            verdict: "no-rules",
            findings: [],
            suggestedCaption: "",
            movie,
            channel: channel.id,
            streamer: null,
        }),
        readFile: async (path) => ({
            path,
            bytes: Bun.file(path).size,
            durationSec: 30,
            width: 1080,
            height: 1920,
            frameRate: 60,
            codec: "h264",
            indexFirst: true,
            ...file,
        }),
        picture: async ({ movie }) => `${movie}.jpg`,
        arm: async () => {
            mac.armed++;
        },
        disarm: async () => {
            mac.disarmed++;
        },
        clock: {
            read: async () => ({ daemon: mac.daemon, armed: mac.armed > mac.disarmed }),
            start: async () => {
                mac.daemon = true;
            },
        },
    };
    return { sites, mac, secrets, deps };
}

export const testHome = () => mkdtempSync(join(tmpdir(), "clips-post-"));

/** One home for many tries. A new home for each would start its own programs, and macOS checks every new program file. */
export function openTestHome(): { empty: () => void; close: () => void } {
    const home = testHome();
    const before = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", home);
    return {
        empty: () => rmSync(clipsDir(), { recursive: true, force: true }),
        close: () => {
            env.testing.set("GENESIS_TOOLS_HOME", before);
            rmSync(home, { recursive: true, force: true });
        },
    };
}
