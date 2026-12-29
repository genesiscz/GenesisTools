import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { manifestPath, readManifest } from "@app/video/clips/manifest";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProviderId } from "@app/video/clips/types";
import { listYoutubeVideos } from "@app/video/lib/youtube/list";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { recordRunningStream } from "../chat-load";
import { readClip } from "../clip";
import { errorText } from "../error-text";
import { slugOf } from "../find";
import { openRecording } from "../open-recording";
import { profilesDir } from "../settings";
import { isYoutubeUrl, providerOfUrl, type SourceSite, vodKey, vodSourceOf, youtubeVideoId } from "../sites";
import { readYoutubeInfo } from "../youtube";
import type { PreparedSource } from "./state";

/** A shorter recording is a test of the stream or a restart. */
const SHORTEST_RECORDING_SEC = 600;

const channelsSchema = z.object({
    slug: z.string(),
    name: z.string().default(""),
    aliases: z.array(z.string()).default([]),
    languages: z.array(z.string()).default([]),
    mainPlatform: z.string().nullish(),
    platforms: z
        .array(z.object({ platform: z.string(), handle: z.string().nullish(), url: z.string().nullish() }))
        .default([]),
});
type StreamerChannels = z.infer<typeof channelsSchema>;

export interface Channel {
    site: SourceSite;
    channel: string;
}

/** The profile that a person means by a name, a slug or an alias; null without a profile. */
export async function profileNamed(query: string): Promise<StreamerChannels | null> {
    const dir = await profilesDir();
    const wanted = slugOf(query);

    if (!dir || !existsSync(dir) || !wanted) {
        return null;
    }

    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
        const parsed = channelsSchema.safeParse(
            SafeJSON.parse(readFileSync(join(dir, file), "utf8"), { strict: true })
        );

        if (!parsed.success) {
            logger.debug({ file, issue: parsed.error.issues[0] }, "[clips] a profile without channels");
            continue;
        }

        const { slug, name, aliases } = parsed.data;

        if ([slug, name, ...aliases].some((known) => slugOf(known) === wanted)) {
            return parsed.data;
        }
    }

    return null;
}

/** The main platform first, then the others: a streamer who moved keeps the old channel without recordings. */
export function channelsOf(profile: StreamerChannels): Channel[] {
    const main = profile.mainPlatform;
    return [...profile.platforms]
        .sort((a, b) => Number(b.platform === main) - Number(a.platform === main))
        .flatMap(({ platform, handle, url }): Channel[] => {
            if (platform === "kick" || platform === "twitch") {
                return handle ? [{ site: platform, channel: handle }] : [];
            }

            return platform === "youtube" && (url || handle) ? [{ site: "youtube", channel: url ?? handle ?? "" }] : [];
        });
}

async function newestOf({ site, channel }: Channel, signal?: AbortSignal): Promise<string | null> {
    if (site === "youtube") {
        for (const tab of ["streams", "videos"] as const) {
            const { videos } = await listYoutubeVideos({ channel, tab, limit: 5, exact: false, signal });
            const video = videos.find(
                (item) =>
                    !["is_live", "is_upcoming", "post_live"].includes(item.liveStatus ?? "") &&
                    (item.durationSec ?? 0) >= SHORTEST_RECORDING_SEC
            );

            if (video) {
                return video.url;
            }
        }

        return null;
    }

    const vods = await CLIP_PROVIDERS[site].listVods(channel, signal);
    const address = { kick: `https://kick.com/${channel}/videos/`, twitch: "https://www.twitch.tv/videos/" };
    const running = vods.find((item) => item.live);

    if (running) {
        logger.info({ site, channel }, `[clips] a stream runs. ${recordRunningStream(address[site] + running.id)}`);
    }

    const vod = vods
        .filter((item) => !item.live && item.access === "public" && item.durationSec >= SHORTEST_RECORDING_SEC)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    return vod ? (vod.pageUrl ?? `${address[site]}${vod.id}`) : null;
}

/** A channel that gave nothing. error null: it is there, and it has no finished recording for everybody. */
interface FailedTry {
    site: string;
    error: unknown;
}

const NO_CHANNEL = /\bhas no (?:such )?channel\b/u;

/** A wrong name, a site that did not answer and a channel without recordings each need another step of the person. */
export function noRecording(name: string, failed: readonly FailedTry[]): Error {
    const tries = failed.map(({ site, error }) => `${site}: ${error === null ? "no recording" : errorText(error)}`);
    const cause = new Error(tries.join("; ") || "no channel is known");
    const silent = failed.find(({ error }) => error !== null && !NO_CHANNEL.test(errorText(error)));

    if (failed.length > 0 && failed.every(({ error }) => error !== null && NO_CHANNEL.test(errorText(error)))) {
        const words = `Nobody with the name "${name}" is on Kick or Twitch. Look at the spelling, or paste the link of a stream`;
        return new Error(words, { cause });
    }

    if (silent?.error instanceof Error && failed.every(({ error }) => error !== null)) {
        return silent.error;
    }

    return new Error(`"${name}" has no finished stream that everybody may see. Paste the link of one`, { cause });
}

/**
 * The newest finished public recording of the first channel that has one. A main channel that does not answer is an
 * error: its streamer's videos somewhere else are not what the person meant.
 */
async function newestRecording(
    channels: readonly Channel[],
    name: string,
    { hasMain, signal }: { hasMain: boolean; signal?: AbortSignal }
): Promise<string> {
    const failed: FailedTry[] = [];

    for (const channel of channels) {
        try {
            const url = await newestOf(channel, signal);

            if (url) {
                return url;
            }

            failed.push({ site: channel.site, error: null });
        } catch (error) {
            signal?.throwIfAborted();

            if (hasMain && channel === channels[0]) {
                throw error;
            }

            logger.debug({ error, channel }, "[clips] a channel gave no recordings");
            failed.push({ site: channel.site, error });
        }
    }

    throw noRecording(name, failed);
}

async function describeRecording(url: string, signal?: AbortSignal): Promise<PreparedSource> {
    const source = vodSourceOf(url);
    const base = { kind: "recording" as const, id: vodKey(source), from: url, site: source.site };

    if (source.site === "youtube") {
        const info = await readYoutubeInfo(url, signal);
        return { ...base, title: info.title ?? source.id, streamer: info.channel ? slugOf(info.channel) : null };
    }

    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);

    if (vod.live) {
        throw new Error(
            `This recording is still live; its clips can be prepared when it is over. ${recordRunningStream(url)}`
        );
    }

    const { streamer } = await openRecording(vod, { provider, id: base.id, url, signal });
    return { ...base, title: vod.title, streamer };
}

function describeFolder(folder: string): PreparedSource {
    const from = resolve(folder);

    if (!existsSync(manifestPath(from))) {
        throw new Error(
            `${from} has no clips-manifest.json. \`${toolCommand("video")} kick clips … --download\` writes one`
        );
    }

    const sections = Object.entries(readManifest(from).providers);
    const [site, section] = sections.sort(
        (a, b) => Object.keys(b[1].clips).length - Object.keys(a[1].clips).length
    )[0] ?? [null, null];
    const clip = section ? Object.values(section.clips)[0] : undefined;

    if (!site || !clip) {
        throw new Error(`The manifest of ${from} names no clip`);
    }

    const streamer = slugOf(clip.channel);
    const hash = createHash("sha1").update(from).digest("hex").slice(0, 6);
    return {
        kind: "folder",
        id: `folder-${streamer}-${hash}`,
        from,
        title: `Clips of ${clip.channelName || clip.channel}`,
        streamer,
        site: site as ClipProviderId,
    };
}

const OWN_CLIP = "clip:";
/** One clip that is there already, as the source of a run. */
export const sourceOfClip = (clipId: string) => `${OWN_CLIP}${clipId}`;

function describeClip(from: string): PreparedSource {
    const { id, title, streamer, source } = readClip(from.slice(OWN_CLIP.length));
    return { kind: "clip", id: `clip-${id}`, from, title, streamer, site: source.site };
}

/** What a person names: a folder of clips, a recording, a channel, or a streamer whose newest recording is meant. */
export async function resolveSource(input: string, signal?: AbortSignal): Promise<PreparedSource> {
    if (input.startsWith(OWN_CLIP)) {
        return describeClip(input);
    }

    if (existsSync(input) && statSync(input).isDirectory()) {
        return describeFolder(input);
    }

    const site = providerOfUrl(input);

    if (youtubeVideoId(input) || (site && CLIP_PROVIDERS[site].parseTarget(input).kind === "vod")) {
        return describeRecording(input, signal);
    }

    if (site) {
        const target = CLIP_PROVIDERS[site].parseTarget(input);

        if (target.kind !== "channel") {
            throw new Error(
                `Give a recording, a channel or a streamer. One clip is added with \`${toolCommand("clips add")}\``
            );
        }

        const url = await newestRecording([{ site, channel: target.channel }], target.channel, {
            hasMain: true,
            signal,
        });
        return describeRecording(url, signal);
    }

    if (isYoutubeUrl(input)) {
        const channels = [{ site: "youtube" as const, channel: input }];
        return describeRecording(await newestRecording(channels, input, { hasMain: true, signal }), signal);
    }

    const profile = await profileNamed(input);
    const handle = slugOf(input);
    // Without a profile the name is tried as the channel's own name.
    const channels: Channel[] = profile
        ? channelsOf(profile)
        : [
              { site: "kick", channel: handle },
              { site: "twitch", channel: handle },
          ];
    const hasMain = Boolean(profile?.mainPlatform);
    const found = await describeRecording(await newestRecording(channels, input, { hasMain, signal }), signal);
    return { ...found, streamer: profile?.slug ?? found.streamer };
}
