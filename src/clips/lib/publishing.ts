import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { ChannelsFile, ClipChannel } from "./channels";
import type { Platform } from "./rules-check";

export function parseAccount(value: string, platforms: readonly string[]): ClipChannel["accounts"][number] {
    const at = value.indexOf("=");
    const platform = value.slice(0, at);
    const url = value.slice(at + 1);

    if (at < 1 || !platforms.includes(platform) || !URL.canParse(url)) {
        throw new Error(`--account "${value}" is not <platform>=<url>; the platforms are ${platforms.join(", ")}`);
    }

    return { platform: platform as Platform, url };
}

export function addChannel(file: ChannelsFile, channel: ClipChannel): ChannelsFile {
    if (file.channels.some((other) => other.id === channel.id)) {
        throw new Error(
            `A channel ${channel.id} already exists; change it with \`tools clips channels edit ${channel.id}\``
        );
    }

    return { ...file, channels: [...file.channels, channel] };
}

export function findChannel(file: ChannelsFile, id: string): ClipChannel {
    const channel = file.channels.find((other) => other.id === id);

    if (!channel) {
        const known = file.channels.map((other) => other.id).join(", ") || "none yet (tools clips channels add)";
        throw new Error(`No channel ${id}. Channels: ${known}`);
    }

    return channel;
}

export function editChannel(
    file: ChannelsFile,
    id: string,
    change: { name?: string; accounts?: ClipChannel["accounts"]; removeAccounts?: string[] }
): ChannelsFile {
    const channel = findChannel(file, id);
    const replaced = new Set([
        ...(change.accounts ?? []).map((a) => a.platform as string),
        ...(change.removeAccounts ?? []),
    ]);
    const next: ClipChannel = {
        ...channel,
        name: change.name ?? channel.name,
        accounts: [...channel.accounts.filter((a) => !replaced.has(a.platform)), ...(change.accounts ?? [])],
    };
    return { ...file, channels: file.channels.map((other) => (other.id === id ? next : other)) };
}

const viewsSchema = z.object({ view_count: z.number().int().nonnegative().nullish() });

/** The view count the site gives for a public link, or null when it gives none. */
export async function readViews(url: string, signal?: AbortSignal): Promise<number | null> {
    const stdout = await runVideoCommand({
        command: [
            "yt-dlp",
            "--no-warnings",
            "--skip-download",
            "--ignore-no-formats-error",
            "--print",
            "%(.{view_count})j",
            url,
        ],
        signal,
    });
    return viewsSchema.parse(SafeJSON.parse(stdout.trim().split("\n")[0], { strict: true })).view_count ?? null;
}
