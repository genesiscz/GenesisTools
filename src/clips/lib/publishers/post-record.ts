import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { classifyPidRecord, parsePidRecord } from "@genesiscz/utils/process/pidfile";
import { z } from "zod";
import { type ChannelsFile, CLIP_PLATFORMS, changeChannels, type Publication, readChannels } from "../channels";
import { changeJsonFile, type ReadRow, readEach, readJsonFile } from "../json-file";
import { clipDir, clipsDir } from "../paths";
import { postRequestSchema } from "./post-request";
import { DISCLOSURES, type Platform, REACHES } from "./types";

/**
 * `planned` waits on this Mac for its time, `late` missed it and waits for the person, `scheduled` waits at the site.
 * `uploading` can go on where it was, `needs-person` waits in the site's app or on its page, and `unknown` means that
 * the last answer was lost: the post may be public, so nothing is sent again by itself.
 */
export const POST_STATES = [
    "planned",
    "late",
    "uploading",
    "processing",
    "scheduled",
    "needs-person",
    "published",
    "failed",
    "unknown",
] as const;
export type PostState = (typeof POST_STATES)[number];

export const postRecordSchema = z.object({
    version: z.literal(1),
    clipId: z.string(),
    channelId: z.string(),
    platform: z.enum(CLIP_PLATFORMS),
    publisher: z.string(),
    state: z.enum(POST_STATES),
    message: z.string().nullable(),
    url: z.string().nullable(),
    /** What the person does now. */
    afterwards: z.array(z.string()),
    movie: z.string(),
    caption: z.string(),
    /** The post that a person confirmed; an upload goes on only for the same one. */
    fingerprint: z.string(),
    /** How the site knows it. No secret: an upload address is in the vault. */
    remote: z.object({ id: z.string(), data: z.record(z.string(), z.string()) }).nullable(),
    /** The approved request of a post with a time: its `at` is that time. */
    plan: postRequestSchema.nullable().default(null),
    startedAt: z.string(),
    updatedAt: z.string(),
    /** What the post says about itself, also when it had no time. Null: posted by hand, or before this key existed. */
    labels: z
        .object({
            madeByAi: z.object({ made: z.boolean(), reason: z.string().nullable() }),
            disclosure: z.enum(DISCLOSURES).nullable(),
        })
        .nullable()
        .default(null),
    /** A person pressed Stop on the upload: the clock does not go on with it. */
    stoppedAt: z.string().nullable().default(null),
    /** Since when the clip is another one than the approved post. */
    changedAt: z.string().nullable().default(null),
    /** Why it is not the approved one any more, when that was not a change of the clip itself. */
    changedWhy: z.string().nullable().default(null),
    /** What the site takes for it, as the person saw it before the click. Null: free. */
    cost: z.object({ usd: z.number().nonnegative(), why: z.string() }).nullable().default(null),
    /** When its link was sent to the programme that pays. */
    submittedAt: z.string().nullable().default(null),
    /** How far this try is at the site. Null: from before this key was kept, or posted by hand. */
    reach: z.enum(REACHES).nullable().default(null),
    /** The run that writes here. A run that another one replaced writes nothing any more. */
    tryId: z.string().nullable().default(null),
    /** When the request began that could make the post whole. From here on nobody uploads it again by himself. */
    lastAt: z.string().nullable().default(null),
    /** When the site said that it has the post. */
    hasAt: z.string().nullable().default(null),
    /** The newest question about the post, and whether the site answered. */
    asked: z.object({ at: z.string(), answered: z.boolean() }).nullable().default(null),
    /**
     * When it went out. site: the site says so, or it answered then to the request that made it public. seen: the app
     * found it public then. word: somebody wrote down then that it is out.
     */
    out: z
        .object({ at: z.string(), by: z.enum(["site", "seen", "word"]) })
        .nullable()
        .default(null),
    /** The site has it, and only the owner of the account sees it. */
    onlyMe: z.boolean().default(false),
    /** A person cancelled it before the site could have it. */
    cancelledAt: z.string().nullable().default(null),
    /** An earlier try without an answer, of which a person said that it is not there. It is asked about once more. */
    gaveUp: z
        .object({
            publisher: z.string(),
            at: z.string(),
            remote: z.object({ id: z.string(), data: z.record(z.string(), z.string()) }),
        })
        .nullable()
        .default(null),
    /** The content of the movie that was approved, so that a changed text is told from a changed movie. */
    movieSha: z.string().nullable().default(null),
    /** This Mac keeps the time. False: the site keeps it, and the clock of the posts sends nothing. */
    clock: z.boolean().default(true),
    views: z.array(z.object({ at: z.string(), count: z.number().int().nonnegative() })).default([]),
});
export type PostRecord = z.infer<typeof postRecordSchema>;

const recordPath = (clipId: string, platform: Platform) => join(clipDir(clipId), "posts", `${platform}.json`);
export const postLockPath = (clipId: string, platform: Platform) => `${recordPath(clipId, platform)}.lock`;

/** A publication that a person recorded by hand ends the wait, whatever the record says. */
function withPublication(record: PostRecord, file: ChannelsFile): PostRecord {
    const known = file.publications.find(
        (item) => item.clipId === record.clipId && item.platform === record.platform && item.url
    );
    return known ? { ...record, state: "published", url: known.url, message: null, afterwards: [] } : record;
}

export function readPost(clipId: string, platform: Platform): PostRecord | null {
    const record = readJsonFile(recordPath(clipId, platform), postRecordSchema);
    return record ? withPublication(record, readChannels()) : null;
}

/** Every time at which the views were read, from both writers. */
function mergedViews(...lists: Array<PostRecord["views"] | undefined>): PostRecord["views"] {
    const byTime = new Map(lists.flatMap((list) => (list ?? []).map((view) => [view.at, view] as const)));
    return [...byTime.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The one writer of a post record. It reads, changes and writes in one step, so a word of a person and a step of a run
 * never pass each other: `change` sees what the other one wrote, and can throw to write nothing. A public post stays
 * public whatever a slower writer holds in memory, and its views and its submission are never lost to it. A public post
 * also takes over its row of an older `channels.json`.
 */
export function changePost(
    { clipId, platform }: Pick<PostRecord, "clipId" | "platform">,
    change: (now: PostRecord | undefined) => z.input<typeof postRecordSchema>
): PostRecord {
    const same = (item: Publication) => item.clipId === clipId && item.platform === platform;
    const channels = readChannels();
    const old = channels.publications.find(same);
    const saved = changeJsonFile(recordPath(clipId, platform), postRecordSchema, (now) => {
        // A publication that he recorded by hand counts for this writer as it does for every reader.
        const current = now && withPublication(now, { ...channels, publications: old ? [old] : [] });
        const byHand = current !== now && now?.state !== "published";
        const out = current?.state === "published" ? current : null;
        const next = { ...change(current), updatedAt: new Date().toISOString() };
        const state = out ? out.state : next.state;
        return {
            ...next,
            state,
            ...(byHand ? { message: null, afterwards: [] } : {}),
            url: next.url ?? out?.url ?? (state === "published" ? (old?.url ?? null) : null),
            out: out ? (out.out ?? next.out) : next.out,
            submittedAt: next.submittedAt ?? now?.submittedAt ?? old?.submittedAt ?? null,
            views: mergedViews(old?.views, now?.views, next.views),
        };
    });

    // The new file is written first, then the old row goes.
    if (old && saved.state === "published") {
        changeChannels((file) => ({ ...file, publications: file.publications.filter((item) => !same(item)) }));
    }

    return saved;
}

/** Writes a whole record, for a new try or for what no run holds. */
export const savePost = (record: z.input<typeof postRecordSchema>): PostRecord => changePost(record, () => record);

/** The holder that a lock file names. Its owner can remove it at any moment, so it is read without a look before. */
function lockRecord(path: string): ReturnType<typeof parsePidRecord> {
    try {
        return parsePidRecord(readFileSync(path, "utf8"));
    } catch (error) {
        logger.debug({ error, path }, "[clips] no lock file of a post to read");
        return null;
    }
}

/** A run of some process holds this post now. Only reads: the lock file names its holder. */
export function postHeld(clipId: string, platform: Platform): boolean {
    const path = postLockPath(clipId, platform);
    const holder = lockRecord(path);
    // A recycled pid must not look like a run that still sends.
    return (
        holder !== null && classifyPidRecord(holder).status !== "dead" && classifyPidRecord(holder).status !== "foreign"
    );
}

/** Each saved post of one clip or of all clips, or why its file cannot be read. A clip.json that broke hides none. */
export function postRows(clipId?: string): ReadRow<PostRecord>[] {
    const root = clipsDir("clips");
    const ids = clipId ? [clipId] : existsSync(root) ? readdirSync(root) : [];
    const channels = readChannels();
    return ids.flatMap((id) => {
        const paths = CLIP_PLATFORMS.map((platform) => recordPath(id, platform)).filter((path) => existsSync(path));
        return readEach(paths, (path) => {
            const record = readJsonFile(path, postRecordSchema);
            return record ? withPublication(record, channels) : undefined;
        });
    });
}

/** The posts that this version can read, the newest first. */
export function listPosts(clipId?: string): PostRecord[] {
    return postRows(clipId)
        .flatMap((row) => {
            if (row.ok) {
                return [row.value];
            }

            logger.warn({ path: row.path, why: row.why }, "[clips] a post cannot be read");
            return [];
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
