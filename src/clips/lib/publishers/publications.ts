import { existsSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { changeChannels, type Publication, readChannels } from "../channels";
import { readClip } from "../clip";
import { clipDir } from "../paths";
import { findChannel } from "../publishing";
import { listPosts, type PostRecord, readPost, savePost } from "./post-record";
import type { Platform } from "./types";

/**
 * Where a clip went out. The home of each row is the post record; a row of an older `channels.json` counts until its
 * record is written. So an older window still gets the list that it knows.
 */
export function listPublications(): Publication[] {
    const rows = new Map(readChannels().publications.map((row) => [`${row.clipId}/${row.platform}`, row]));

    for (const post of listPosts().filter((item) => item.state === "published")) {
        rows.set(`${post.clipId}/${post.platform}`, publicationOf(post));
    }

    return [...rows.values()];
}

function publicationOf({ clipId, channelId, platform, url, submittedAt, views }: PostRecord): Publication {
    return { clipId, channelId, platform, url, submittedAt, views };
}

export interface Published {
    clipId: string;
    channelId: string;
    platform: Platform;
    url: string | null;
    submitted: boolean;
    now: string;
}

/** Records that a clip is out, by a person's word. One clip goes to one channel; the same place again updates the link. */
export function recordPublished({ clipId, channelId, platform, url, submitted, now }: Published): Publication {
    findChannel(readChannels(), channelId);
    const elsewhere = listPublications().find((row) => row.clipId === clipId && row.channelId !== channelId);

    if (elsewhere) {
        throw new Error(
            `The clip ${clipId} already went to the channel ${elsewhere.channelId}; one clip goes to one channel`
        );
    }

    const earlier = readPost(clipId, platform);
    const clip = earlier ? null : readClip(clipId);
    const base = earlier ?? {
        version: 1 as const,
        clipId,
        platform,
        publisher: "manual",
        movie: clip?.movie ?? "",
        caption: "",
        fingerprint: "",
        remote: null,
        plan: null,
        startedAt: now,
    };
    const saved = savePost({
        ...base,
        channelId,
        state: "published",
        message: null,
        afterwards: [],
        url: url ?? earlier?.url ?? null,
        out: earlier?.out ?? { at: now, by: "word" },
        submittedAt: submitted ? now : (earlier?.submittedAt ?? null),
        updatedAt: now,
    });
    return publicationOf(saved);
}

export function addViews(
    { clipId, platform }: { clipId: string; platform: string },
    count: number,
    at: string
): Publication {
    const row = listPublications().find((item) => item.clipId === clipId && item.platform === platform);

    if (!row) {
        throw new Error(
            `No publication of ${clipId} on ${platform}; record it with \`${toolCommand("clips publish")}\``
        );
    }

    const view = { at, count };

    // A clip whose folder is gone has no place for a record, so its old row goes on to hold the views.
    if (!existsSync(clipDir(clipId))) {
        const next = { ...row, views: [...row.views, view] };
        changeChannels((file) => ({
            ...file,
            publications: file.publications.map((item) =>
                item.clipId === clipId && item.platform === platform ? next : item
            ),
        }));
        return next;
    }

    if (!readPost(clipId, row.platform)) {
        recordPublished({ ...row, submitted: false, now: at });
    }

    const record = readPost(clipId, row.platform);

    if (!record) {
        throw new Error(`The post of ${clipId} on ${platform} was not saved`);
    }

    return publicationOf(savePost({ ...record, state: "published", views: [...record.views, view] }));
}
