import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import type { ProgressListener } from "@genesiscz/utils/progress";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { XFetch } from "./drivers/define";
import { pickMp4, variantSize } from "./parse/media";
import type { XConversation, XMedia, XQuotedPost } from "./types";

const { log } = logger.scoped("x");
const FILES_AT_ONCE = 4;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
/** A long 4K video passes this; a smaller `maxHeight` is the answer then. */
const MAX_BYTES = 4 * 1024 ** 3;

export interface XFile {
    postId: string;
    type: XMedia["type"];
    path: string;
    url: string;
    bytes: number;
    width: number | null;
    height: number | null;
    durationSec: number | null;
    /** `present`: the file was there from an earlier call. */
    via: "direct" | "yt-dlp" | "present";
}

export interface XSavedMedia {
    files: XFile[];
    failed: { postId: string; url: string; error: string }[];
}

export interface SaveMediaOptions {
    dir: string;
    /** The tallest video to take, e.g. 720. Default: the best there is. */
    maxHeight?: number;
    /** Also the media of the parents, the thread and the replies. Default: the post and the post it quotes. */
    all?: boolean;
    signal?: AbortSignal;
    fetch?: XFetch;
    onProgress?: ProgressListener;
    /** Runs yt-dlp; a test passes its own. */
    run?: (command: string[], signal?: AbortSignal) => Promise<unknown>;
}

interface Job {
    post: XQuotedPost;
    media: XMedia;
    /** Its place among all media of the post, from 1. */
    place: number;
    /** Its place among the videos of the post, from 1, as yt-dlp counts them. */
    video: number;
}

function jobsOf(conversation: XConversation, all: boolean): Job[] {
    const { post, parents, thread, replies } = conversation;
    const posts = all ? [...parents, post, ...thread, ...replies] : [post];
    const seen = new Map<string, XQuotedPost>();

    for (const one of posts) {
        seen.set(one.id, one);

        if (one.quote) {
            seen.set(one.quote.id, seen.get(one.quote.id) ?? one.quote);
        }
    }

    return [...seen.values()].flatMap((one) =>
        one.media.map((media, index) => ({
            post: one,
            media,
            place: index + 1,
            video: one.media.slice(0, index + 1).filter((item) => item.type !== "photo").length,
        }))
    );
}

async function download({ url, path, options }: { url: string; path: string; options: SaveMediaOptions }) {
    const signals = [AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])];
    const response = await (options.fetch ?? fetch)(url, { signal: AbortSignal.any(signals) });

    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }

    const size = Number(response.headers.get("content-length") ?? 0);

    if (size > MAX_BYTES) {
        throw new Error(`it is ${Math.round(size / 1024 ** 2)} MB; ask for a smaller one with maxHeight`);
    }

    // A download that stops half-way never leaves a file that looks whole, and two at once never share a file.
    const part = `${path}.${randomUUID()}.part`;

    try {
        const file = Bun.file(part).writer();
        let bytes = 0;

        try {
            for await (const chunk of response.body ?? []) {
                file.write(chunk);
                // Waits for the disk, so a fast network does not collect the whole video in memory.
                await file.flush();
                bytes += chunk.byteLength;
                options.onProgress?.({ message: `loading ${basename(path)}`, done: bytes, total: size });
            }
        } finally {
            await file.end();
        }

        if (size > 0 && bytes !== size) {
            throw new Error(`only ${bytes} of ${size} bytes came`);
        }

        renameSync(part, path);
    } catch (error) {
        rmSync(part, { force: true });
        throw error;
    }
}

/** The part of a file name that comes from a source outside: it may hold no path. */
function nameOf({ author, id }: XQuotedPost): string {
    return `${author.handle}-${id}`.replace(/[^\w-]/g, "_");
}

/** What tells a copy with a height limit from the best one: its real height, or the limit when that is not known. */
function heightMark(height: number | undefined, maxHeight: number | undefined): string {
    if (maxHeight === undefined) {
        return "";
    }

    return height === undefined ? `-max${maxHeight}p` : `-${height}p`;
}

async function withYtDlp({ job, path, options }: { job: Job; path: string; options: SaveMediaOptions }) {
    const tall = options.maxHeight ? `[height<=${options.maxHeight}]` : "";
    const command = [
        "yt-dlp",
        "--no-warnings",
        "--playlist-items",
        String(job.video),
        "--format",
        `bv*${tall}+ba/b${tall}/b`,
        "--merge-output-format",
        "mp4",
        "--output",
        path,
        job.post.url,
    ];
    const run =
        options.run ??
        ((line: string[], signal?: AbortSignal) =>
            runVideoCommand({ command: line, signal, timeoutMs: DOWNLOAD_TIMEOUT_MS }));
    await run(command, options.signal);
}

async function save(job: Job, options: SaveMediaOptions): Promise<XFile> {
    const { post, media } = job;
    const mp4 = media.type === "photo" ? null : pickMp4(media, { maxHeight: options.maxHeight });
    const url = media.type === "photo" ? media.url : (mp4?.url ?? media.url);
    const extension = media.type === "photo" ? extname(new URL(url).pathname) || ".jpg" : ".mp4";
    const size = mp4 ? variantSize(mp4.url) : null;
    const mark = media.type === "photo" ? "" : heightMark(size?.height, options.maxHeight);
    const path = join(options.dir, `${nameOf(post)}-${job.place}${mark}${extension}`);
    let via: XFile["via"] = "present";

    if (!existsSync(path)) {
        via = "direct";

        try {
            if (media.type !== "photo" && !mp4) {
                throw new Error("the post names no mp4 file");
            }

            await download({ url, path, options });
        } catch (error) {
            options.signal?.throwIfAborted();

            if (media.type === "photo") {
                throw error;
            }

            log.debug({ error, postId: post.id }, "the direct download failed; trying yt-dlp");
            await withYtDlp({ job, path, options });
            via = "yt-dlp";
        }
    }

    return {
        postId: post.id,
        type: media.type,
        path,
        url,
        bytes: statSync(path).size,
        width: size?.width ?? media.width,
        height: size?.height ?? media.height,
        durationSec: media.durationSec,
        via,
    };
}

/** Saves the photos and videos of a read post. One that fails is named in `failed` and does not stop the others. */
export async function saveMedia(conversation: XConversation, options: SaveMediaOptions): Promise<XSavedMedia> {
    const saved: XSavedMedia = { files: [], failed: [] };
    mkdirSync(options.dir, { recursive: true });
    const outcomes = await mapPool({
        items: jobsOf(conversation, options.all === true),
        jobs: FILES_AT_ONCE,
        signal: options.signal,
        task: async (job) => {
            try {
                return { file: await save(job, options) };
            } catch (error) {
                options.signal?.throwIfAborted();
                const message = error instanceof Error ? error.message : String(error);
                return { failure: { postId: job.post.id, url: job.media.url, error: message } };
            }
        },
    });

    // A pool that was stopped gives what it has, which would read as a post with fewer files.
    options.signal?.throwIfAborted();

    for (const outcome of outcomes) {
        if (outcome.file) {
            saved.files.push(outcome.file);
        } else {
            saved.failed.push(outcome.failure);
        }
    }

    return saved;
}
