import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { convertFileToMonoMp3 } from "@genesiscz/utils/audio/converter";
import { logger } from "@genesiscz/utils/logger";
import { pickMp4, X_HTTP_DRIVERS, type XMedia, XReader, XStore } from "@genesiscz/utils/x";

import {
    contentTypeIsHls,
    contentTypeIsMedia,
    extensionOf,
    isAudioExtension,
    isHls,
    isMediaExtension,
    type RemoteSource,
} from "./drivers.ts";
import { readMediaCache, writeMediaCache } from "./media-cache.ts";

const { log } = logger.scoped("transcribe");

const USER_AGENT = "GenesisTools transcribe/1.0";
/** For all the drivers together, not for each. */
const X_LOOKUP_TIMEOUT_MS = 30_000;
/** A 38-minute 256 kbps MP4 is ~70 MB. Refuse a rendition that would fill the disk. */
const MAX_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
/** An HLS playlist is transcoded straight from the network; a live one never ends, so it gets a deadline. */
const HLS_CONVERT_TIMEOUT_MS = 15 * 60 * 1000;

export type MediaConvert = (inputPath: string, outputPath: string, options?: { timeoutMs?: number }) => Promise<string>;

export interface AcquiredAudio {
    audioPath: string;
    driver: RemoteSource["driver"];
    sourceUrl: string;
    mediaUrl: string;
    /** True when the audio came from the one-hour convert cache. */
    cached: boolean;
    cleanup: () => Promise<void>;
}

/** The callable part of `fetch`. Tests do not have to fake `preconnect`. */
export type MediaFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AcquireDeps {
    fetch?: MediaFetch;
    convert?: MediaConvert;
    /** Test seam. Production uses the OS temp dir. */
    dir?: string;
    /** Keep the converted audio here for one hour. */
    cacheDir?: string;
    /** Override the cache identity. Defaults to the post id or the direct URL. */
    cacheKey?: string;
    now?: () => number;
}

export function remoteCacheKey(source: RemoteSource): string {
    return source.driver === "x" ? `x:${source.statusId}` : `direct:${source.url}`;
}

/** A post read in full would cost requests for replies that nobody hears. */
async function readXVideo(statusId: string, fetchImpl: MediaFetch, store: XStore): Promise<XMedia> {
    try {
        const reader = new XReader({
            drivers: X_HTTP_DRIVERS,
            store,
            fetch: fetchImpl,
            signal: AbortSignal.timeout(X_LOOKUP_TIMEOUT_MS),
        });
        const { post, coverage } = await reader.read(statusId, { replies: 0 });
        const video = [...post.media, ...(post.quote?.media ?? [])].find((item) => item.type !== "photo");

        if (!video) {
            throw new Error(
                coverage.media
                    ? `X post ${statusId} has no video.`
                    : `X post ${statusId} could be read only as text now, so its video is not known.`
            );
        }

        return video;
    } finally {
        store.close();
    }
}

/** Duration from the post's data. Does not download the video, and writes nothing: a price is only a question. */
export async function fetchXDurationSec(statusId: string, fetchImpl: MediaFetch = fetch): Promise<number> {
    const { durationSec } = await readXVideo(statusId, fetchImpl, XStore.snapshot());

    if (durationSec === null) {
        throw new Error(`X post ${statusId} has no video duration.`);
    }

    return durationSec;
}

export async function acquireRemoteAudio(source: RemoteSource, deps: AcquireDeps = {}): Promise<AcquiredAudio> {
    const fetchImpl = deps.fetch ?? fetch;
    const convert = deps.convert ?? convertFileToMonoMp3;
    const cacheKey = deps.cacheKey ?? remoteCacheKey(source);
    const now = deps.now?.() ?? Date.now();

    if (deps.cacheDir) {
        const hit = await readMediaCache(deps.cacheDir, cacheKey, now);

        if (hit) {
            log.info({ driver: source.driver, cacheKey }, "reusing converted audio");

            return {
                audioPath: hit,
                driver: source.driver,
                sourceUrl: source.url,
                mediaUrl: source.url,
                cached: true,
                cleanup: async () => {},
            };
        }
    }

    const dir = deps.dir ?? (await mkdtemp(join(tmpdir(), "transcribe-url-")));
    const cleanup = async (): Promise<void> => {
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
            log.debug({ error, dir }, "transcribe temp cleanup failed");
        });
    };

    // runTranscription calls process.exit on failure, which skips a caller's finally.
    process.once("exit", () => {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch (error) {
            log.debug({ error, dir }, "transcribe temp cleanup failed");
        }
    });

    try {
        const mediaUrl = source.driver === "x" ? await resolveXMedia(source.statusId, fetchImpl) : source.url;
        log.info({ driver: source.driver, mediaHost: safeHost(mediaUrl) }, "remote media resolved");
        const produced = await materializeAudio(mediaUrl, dir, fetchImpl, convert);
        const audioPath = deps.cacheDir ? await writeMediaCache(deps.cacheDir, cacheKey, produced, now) : produced;

        if (deps.cacheDir) {
            await cleanup();
        }

        return {
            audioPath,
            driver: source.driver,
            sourceUrl: source.url,
            mediaUrl,
            cached: false,
            cleanup: deps.cacheDir ? async () => {} : cleanup,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

async function resolveXMedia(statusId: string, fetchImpl: MediaFetch): Promise<string> {
    const video = await readXVideo(statusId, fetchImpl, new XStore());
    // Speech needs no large picture, so the smallest file is the right one.
    const file = pickMp4(video, { smallest: true });
    log.info({ statusId, bitrate: file?.bitrate ?? null }, "picked the X video file");

    return file?.url ?? video.url;
}

async function materializeAudio(
    mediaUrl: string,
    dir: string,
    fetchImpl: MediaFetch,
    convert: MediaConvert
): Promise<string> {
    const output = join(dir, "audio.mp3");

    if (isHls(mediaUrl)) {
        return convertHls(mediaUrl, output, convert);
    }

    const ext = extensionOf(mediaUrl);
    const knownMedia = isMediaExtension(ext);
    const saved = join(dir, `source${knownMedia ? ext : ""}`);
    const playlist = await downloadMedia(mediaUrl, saved, fetchImpl, knownMedia);

    // An extensionless playlist: ffmpeg reads it from its own (post-redirect) URL, so relative segment
    // and key URLs resolve against the server, never against the temp folder.
    if (playlist) {
        return convertHls(playlist, output, convert);
    }

    const savedExt = extname(saved).toLowerCase();

    if (isAudioExtension(savedExt)) {
        return saved;
    }

    try {
        return await convert(saved, output);
    } catch (error) {
        // ffmpeg's words for a file with a picture and no sound track, common for short clips on X.
        if (error instanceof Error && /matches no streams/.test(error.message)) {
            throw new Error("The video has no sound track, so there is nothing to transcribe.", { cause: error });
        }

        throw error;
    }
}

async function convertHls(playlistUrl: string, output: string, convert: MediaConvert): Promise<string> {
    try {
        return await convert(playlistUrl, output, { timeoutMs: HLS_CONVERT_TIMEOUT_MS });
    } catch (error) {
        log.warn({ error, mediaHost: safeHost(playlistUrl) }, "hls transcode failed");
        throw new Error(
            `The HLS stream from ${safeHost(playlistUrl)} did not convert within ${HLS_CONVERT_TIMEOUT_MS / 60_000} minutes or failed. Live streams are not supported.`,
            { cause: error }
        );
    }
}

/** Saves the media to `dest`; for an HLS playlist (by Content-Type) saves nothing and returns its final URL. */
async function downloadMedia(
    url: string,
    dest: string,
    fetchImpl: MediaFetch,
    knownMedia: boolean
): Promise<string | null> {
    const response = await fetchImpl(url, {
        headers: { accept: "*/*", "user-agent": USER_AGENT },
        redirect: "follow",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
        throw new Error(`Download failed (HTTP ${response.status}) for ${safeHost(url)}.`);
    }

    const type = response.headers.get("content-type");

    if (contentTypeIsHls(type)) {
        await response.body?.cancel().catch((error: unknown) => {
            log.debug({ error }, "cancel of playlist response failed");
        });
        return response.url || url;
    }

    if (!knownMedia && !contentTypeIsMedia(type)) {
        await response.body?.cancel().catch((error: unknown) => {
            log.debug({ error }, "cancel of non-media response failed");
        });
        throw new Error(
            `That URL is not a video or audio file (${type ?? "no content-type"}). ` +
                "The direct driver accepts a media URL. A YouTube or X page needs its own driver, and an ordinary web page is not supported."
        );
    }

    const declared = Number(response.headers.get("content-length") ?? "0");

    if (Number.isFinite(declared) && declared > MAX_BYTES) {
        await response.body?.cancel().catch((error: unknown) => {
            log.debug({ error }, "cancel of oversized response failed");
        });
        throw new Error(`Remote file is ${declared} bytes, over the ${MAX_BYTES} byte cap.`);
    }

    const body = response.body;

    if (!body) {
        throw new Error(`Download of ${safeHost(url)} returned an empty body.`);
    }

    // Each chunk goes straight to disk, so the peak memory is one chunk, not the whole file twice.
    // A partial file stays in the temp dir, which the caller's cleanup removes.
    const reader = body.getReader();
    const writer = Bun.file(dest).writer();
    let total = 0;

    try {
        while (true) {
            const step = await reader.read();

            if (step.done) {
                break;
            }

            if (!step.value) {
                continue;
            }

            total += step.value.byteLength;

            if (total > MAX_BYTES) {
                await reader.cancel().catch((error: unknown) => {
                    log.debug({ error }, "cancel of oversized stream failed");
                });
                throw new Error(`Remote file exceeded ${MAX_BYTES} bytes.`);
            }

            writer.write(step.value);
            await writer.flush();
        }
    } finally {
        await writer.end();
    }

    return null;
}

function safeHost(url: string): string {
    try {
        return new URL(url).hostname;
    } catch {
        return "unknown-host";
    }
}
