import { existsSync, linkSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hlsInputArgs } from "@genesiscz/utils/hls/ffmpeg-input";
import { logger } from "@genesiscz/utils/logger";
import type { ClipProviderId } from "./types";

/**
 * ffmpeg may open only these protocols for a clip or VOD input and every playlist and segment it names: a remote answer
 * then cannot point ffmpeg at a local file, a pipe or another protocol.
 */
const FFMPEG_INPUT_PROTOCOLS = "https,tls,tcp,crypto";
/** For a playlist this tool wrote itself, which names only files beside it. */
const FFMPEG_LOCAL_PROTOCOLS = "file,crypto";

/** One part of a file name from a site's answer (a channel, an id, a date): any other character becomes `-`. */
export function fileNamePart(value: string): string {
    return value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Joins the non-empty parts into `<parts>.mp4` and refuses a name that is not one plain file name. */
export function mp4FileName(parts: string[]): string {
    const name = `${parts.filter(Boolean).join("-")}.mp4`;

    if (name !== basename(name) || name.startsWith(".") || name.length > 240) {
        throw new Error(`"${name}" is not a file name this tool writes`);
    }

    return name;
}

/** The size of a regular file at `path`; 0 when nothing, an empty file or something else (a folder) is there. */
export function regularFileBytes(path: string): number {
    if (!existsSync(path)) {
        return 0;
    }

    const stat = statSync(path);
    return stat.isFile() ? stat.size : 0;
}

/** True for a host name ffmpeg must not be sent to: this Mac, a private network or an IP literal. */
function isLocalHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        /^\d+(\.\d+){3}$/.test(host) ||
        host.includes(":")
    );
}

/** `url` when it is an https URL on a public host name, else throws: a site's answer decides what ffmpeg opens. */
export function requireRemoteHttpsUrl(url: string, what: string): string {
    let parsed: URL;

    try {
        parsed = new URL(url);
    } catch {
        logger.debug({ what }, "Media URL does not parse");
        throw new Error(`${what}: the site answered a media URL that does not parse`);
    }

    if (parsed.protocol !== "https:" || isLocalHost(parsed.hostname) || parsed.username || parsed.password) {
        throw new Error(`${what}: the site answered a media URL that is not https on a public host (${parsed.origin})`);
    }

    return url;
}

const MEDIA_HOSTS: Record<ClipProviderId, readonly string[]> = {
    kick: ["kick.com", "live-video.net", "cloudfront.net"],
    twitch: ["twitch.tv", "ttvnw.net", "twitchcdn.net", "cloudfront.net"],
};

export function requireProviderMediaUrl(url: string, provider: ClipProviderId): string {
    requireRemoteHttpsUrl(url, `${provider} media`);
    const parsed = new URL(url);
    if (
        (parsed.port && parsed.port !== "443") ||
        !MEDIA_HOSTS[provider].some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))
    ) {
        throw new Error(`${provider} answered a media URL outside its supported CDN hosts`);
    }
    return url;
}

/** Check the playlists, segments and encryption keys before an external media process reads the playlist. */
export function validateProviderPlaylist(text: string, base: string, provider: ClipProviderId): void {
    if (!text.trimStart().startsWith("#EXTM3U")) {
        return;
    }
    for (const line of text.split(/\r?\n/)) {
        const value = line.trim();
        if (value && !value.startsWith("#")) {
            requireProviderMediaUrl(new URL(value, base).href, provider);
        }
        for (const match of value.matchAll(/URI="([^"]+)"/g)) {
            requireProviderMediaUrl(new URL(match[1], base).href, provider);
        }
    }
}

/**
 * `ffmpeg -c copy` from `input` into an MP4 at `output`; `cut` seeks to a keyframe and stops after `lengthSec`. With
 * `leadSec` it reads from that much earlier, and the file still starts at `fromSec`: the player hides what is before.
 */
export function copyToMp4Command({
    input,
    output,
    cut,
    local = false,
}: {
    input: string;
    output: string;
    /** `input` is a playlist of this tool on this disk; ffmpeg then opens files and nothing on the network. */
    local?: boolean;
    cut?: { fromSec: number; lengthSec: number; leadSec?: number };
}): string[] {
    const leadSec = cut?.leadSec ?? 0;
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        local ? FFMPEG_LOCAL_PROTOCOLS : FFMPEG_INPUT_PROTOCOLS,
        ...hlsInputArgs(input),
        // A seek to the very start is not nothing: in an HLS input it drops the first seconds.
        ...(cut && cut.fromSec > leadSec ? ["-ss", String(cut.fromSec - leadSec)] : []),
        "-i",
        input,
        ...(cut ? ["-t", String(cut.lengthSec + leadSec)] : []),
        ...(leadSec > 0 ? ["-output_ts_offset", String(-leadSec)] : []),
        "-c",
        "copy",
        "-bsf:a",
        "aac_adtstoasc",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        output,
    ];
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/**
 * Gives `file` the name `output` only when no file has it at this moment; `file` itself stays under its own name.
 * `exists`: a finished file is there, and it was left as it is.
 */
export function publishIfFree(file: string, output: string): "saved" | "exists" {
    try {
        // A hard link publishes only when no file has the name; rename would replace one.
        linkSync(file, output);
        return "saved";
    } catch (error) {
        if (errorCode(error) === "EEXIST") {
            // Only a non-empty regular file is a finished download; a folder or an empty file in the way is not.
            if (regularFileBytes(output) > 0) {
                return "exists";
            }

            throw new Error(`${output} exists but is not a non-empty file; move it away or use --force`, {
                cause: error,
            });
        }

        throw new Error(
            "The filesystem cannot publish this file without replacement; use --force to permit replacement",
            { cause: error }
        );
    }
}

/**
 * `write` fills a file in a private folder made for this run beside `output` (`.video-part-XXXXXX/`), so two runs never
 * share a half-written file and nothing planted there redirects the write. The file then becomes `output`: with
 * `force` it replaces what is there, without it a file that appeared meanwhile stays and the result is `exists`. The
 * private folder is removed whether `write` succeeds, fails or is cancelled.
 */
export async function writeThenPublish({
    output,
    force,
    write,
}: {
    output: string;
    force: boolean;
    write: (partPath: string) => Promise<unknown>;
}): Promise<"saved" | "exists"> {
    const staging = mkdtempSync(join(dirname(output), ".video-part-"));

    try {
        const part = join(staging, basename(output));
        await write(part);

        if (force) {
            renameSync(part, output);
            return "saved";
        }

        return publishIfFree(part, output);
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
}
