import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { AUDIENCES } from "../audience/levels";
import { planVersion } from "../audience/versions";
import { CLIP_PLATFORMS, readChannels } from "../channels";
import { type Clip, readClip } from "../clip";
import { exportsOf, lastChangeOf } from "../clip-exports";
import { clipName, nameOf } from "../clip-name";
import { postOfVideoClip } from "../compilation/post";
import { postCaption } from "../post-caption";
import { readProfile } from "../profiles";
import { findChannel } from "../publishing";
import { profilesDir } from "../settings";
import { contentOf } from "../studio/made-files";
import { studioPost } from "../studio/post";
import { hashtagsOf } from "./caption-parts";
import { openContext, type PostingDeps } from "./deps";
import { check, earlierPost, missing, when } from "./earlier-post";
import { PublisherError } from "./http";
import { listPosts, readPost } from "./post-record";
import type { PostRequest } from "./post-request";
import { textCounterSchema, textCounters } from "./post-text";
import { listPublications } from "./publications";

export { type PostRequest, postRequestSchema } from "./post-request";

import { publisherFor } from "./registry";
import {
    type AccountView,
    DISCLOSURES,
    type PostContent,
    type PostField,
    type PostFinding,
    type Publisher,
    type PublisherContext,
    postFieldSchema,
    postFindingSchema,
} from "./types";

/** A post never gets a time for its title: the words that came with the clip say more. */
function titleOf(clip: Clip): string {
    const { text, from } = clipName(clip);
    return from === "time" ? clip.title : text;
}

/** Exactly what goes out, for a person to look at. */
export const postPreviewSchema = z.object({
    clipId: z.string(),
    channelId: z.string(),
    channelName: z.string(),
    platform: z.enum(CLIP_PLATFORMS),
    publisher: z.string(),
    publisherTitle: z.string(),
    /** False: the tool only prepares it, and a person posts it on the site. */
    posts: z.boolean(),
    movie: z.string(),
    /** The version of the clip that this account gets, because its level is stricter. Null: the clip's own movie. */
    version: z
        .object({
            level: z.enum(AUDIENCES),
            title: z.string(),
            /** What is hidden in it and not in the clip. */
            say: z.string(),
            /** False: `clip.export` with `audience` makes it. */
            isMade: z.boolean(),
        })
        .nullable(),
    durationSec: z.number().nullable(),
    bytes: z.number(),
    /** The frame that stands for the clip. */
    picture: z.string(),
    coverSec: z.number(),
    account: z.object({ name: z.string(), handle: z.string().nullable(), url: z.string().nullable() }).nullable(),
    /** Sent only to a site with a title of its own. */
    title: z.string(),
    tags: z.array(z.string()),
    caption: z.string(),
    hashtags: z.array(z.string()),
    /** How much of each limit of the site the text uses. */
    counters: z.array(textCounterSchema),
    /** When it goes out; null: now. */
    at: z.string().nullable(),
    /** Who keeps a post with a time: the site, or this Mac (then it must be awake). */
    waits: z.enum(["site", "mac"]).nullable(),
    disclosure: z.enum(DISCLOSURES).nullable(),
    madeByAi: z.object({ made: z.boolean(), reason: z.string().nullable() }),
    fields: z.array(postFieldSchema),
    findings: z.array(postFindingSchema),
    /** False while a finding is `missing`. */
    ready: z.boolean(),
    /** An upload that stopped goes on with this post. */
    resumes: z.boolean(),
    consent: z.array(z.string()),
    /** What the site takes for this post; null: free. It is not part of the fingerprint, the caption that sets it is. */
    cost: z.object({ usd: z.number().nonnegative(), why: z.string() }).nullable(),
    afterwards: z.array(z.string()),
    /** Goes back with `post.start`: another post than the shown one is refused. */
    fingerprint: z.string(),
});
export type PostPreview = z.infer<typeof postPreviewSchema>;

/** A site takes a time this far ahead at least, and a year at most. */
const MIN_AHEAD_MS = 2 * 60_000;
const MAX_AHEAD_MS = 366 * 86_400_000;

function fieldFindings(fields: readonly PostField[]): PostFinding[] {
    return fields.flatMap(({ id, label, options, value }) => {
        const chosen = options.find((option) => option.id === value);

        if (value === null) {
            return [missing(id, `Choose: ${label} (${options.map((option) => option.id).join(", ")})`)];
        }

        if (!chosen) {
            return [
                missing(id, `${label} has no choice "${value}" (${options.map((option) => option.id).join(", ")})`),
            ];
        }

        return chosen.blocked ? [missing(id, `${label}, ${chosen.label}: ${chosen.blocked}`)] : [];
    });
}

/** The answers of the sites, so that a window can ask on every change of the caption. */
const recentAccounts = new WeakMap<PostingDeps, Map<string, { at: number; view: AccountView | null }>>();

async function readAccount(
    deps: PostingDeps,
    publisher: Publisher,
    context: PublisherContext,
    maxAgeMs: number
): Promise<{ account: AccountView | null; findings: PostFinding[] }> {
    if (publisher.connectMethods.length === 0) {
        return { account: null, findings: [] };
    }

    if (!context.account) {
        return { account: null, findings: [missing("account", `the channel is not connected to ${publisher.title}`)] };
    }

    try {
        const key = `${publisher.id} ${context.account.accountId}`;
        const recent = recentAccounts.get(deps) ?? new Map<string, { at: number; view: AccountView | null }>();
        const known = recent.get(key);

        if (known && deps.host.now() - known.at < maxAgeMs) {
            return { account: known.view, findings: [] };
        }

        const view = await publisher.account(context);
        recentAccounts.set(deps, recent.set(key, { at: deps.host.now(), view }));
        return { account: view, findings: [] };
    } catch (error) {
        if (error instanceof PublisherError) {
            return { account: null, findings: [missing("account", error.message)] };
        }

        throw error;
    }
}

export interface LookedPost {
    preview: PostPreview;
    content: PostContent;
    /** The content of the movie: what goes out has to be the same. */
    sha: string;
    /** This click changes the text of a post that is there. */
    changes: boolean;
}

export async function previewPost(
    deps: PostingDeps,
    request: PostRequest,
    signal: AbortSignal,
    /** How old the site's answer about the account may be. A post always asks anew. */
    {
        accountMaxAgeMs = 0,
        due = false,
    }: {
        accountMaxAgeMs?: number;
        /** The time of a planned post has come. */
        due?: boolean;
    } = {}
): Promise<LookedPost> {
    const { clipId, channelId, platform, coverSec = 0, at = null } = request;
    const clip = readClip(clipId);
    const channel = findChannel(readChannels(), channelId);
    const publisher = publisherFor(deps.publishers, { channel, platform, publisher: request.publisher });
    const [newest] = exportsOf(clipId);
    const { audience } = channel.accounts.find((item) => item.platform === platform) ?? {};
    const version = audience ? await planVersion(clip, audience) : null;
    const movie = version?.isMade ? version.path : newest;

    if (!movie) {
        throw new Error(`${nameOf(clip)} has no finished movie yet. Export it first.`);
    }

    const needsMade = request.caption === undefined || request.title === undefined;
    const made = needsMade ? await postCaption({ clip, channel, platform }) : null;
    const studio = await studioPost(clip, platform, movie);
    const video = needsMade ? await postOfVideoClip(clip, audience) : null;
    const caption =
        request.caption ?? video?.text ?? [made?.caption, ...(studio?.lines ?? [])].filter(Boolean).join("\n");
    const title = request.title ?? video?.title ?? made?.title ?? titleOf(clip);
    const tags = request.tags ?? hashtagsOf(caption).map((tag) => tag.slice(1));
    const schedules = publisher.capabilities.schedules;
    const dir = await profilesDir();
    const slug = channel.scope.kind === "streamer" ? channel.scope.slug : clip.streamer;
    const profile = dir && slug ? readProfile(dir, slug) : null;
    const pays = Boolean(profile?.rules?.pay);
    const context = await openContext({ deps, publisher, channel, platform, signal });
    const [file, rules, who] = await Promise.all([
        deps.readFile(movie, signal),
        deps.check({ movie, channel, platform, caption, signal }),
        readAccount(deps, publisher, context, accountMaxAgeMs),
    ]);
    const { account } = who;
    const asked: PostContent = {
        platform,
        caption,
        title,
        tags,
        publishAt: schedules ? at : null,
        madeByAi: studio?.label(request.madeByAi) ?? {
            made: request.madeByAi?.made ?? false,
            reason: request.madeByAi?.reason ?? null,
        },
        disclosure: request.disclosure ?? (pays ? null : "none"),
        coverSec,
        settings: request.settings ?? {},
        onScreen: profile?.rules?.onScreen ?? [],
    };
    const fields = publisher.fields(asked, account);
    const settings = Object.fromEntries(fields.flatMap(({ id, value }) => (value === null ? [] : [[id, value]])));
    const content: PostContent = { ...asked, settings };
    const connection = channel.accounts.find((item) => item.platform === platform)?.connection;
    const sha = contentOf(movie);
    const fingerprint = createHash("sha256")
        .update(
            SafeJSON.stringify([
                clipId,
                channelId,
                publisher.id,
                connection?.accountId ?? null,
                movie,
                file.bytes,
                sha,
                content,
                at,
            ])
        )
        .digest("hex");
    const saved = readPost(clipId, platform);
    const earlier = earlierPost(deps, { earlier: saved, caption, fingerprint, sha, at, due, publisher, context });
    const recorded = listPublications().some((item) => item.clipId === clipId && item.platform === platform);
    // Channels with a finished post are found by the rules check; this one still waits in an app or on a page.
    const elsewhere = listPosts(clipId).find((post) => post.channelId !== channelId && post.state !== "failed");
    const findings: PostFinding[] = [
        ...earlier.findings,
        ...(version && !version.isMade
            ? [
                  missing(
                      "audience",
                      `this account is for “${version.title}”, and the version of the clip for it is not made yet. ${version.say}`
                  ),
              ]
            : []),
        ...(elsewhere
            ? [
                  missing(
                      "channel",
                      `this clip already goes to the channel ${elsewhere.channelId}; one clip goes to one channel`
                  ),
              ]
            : []),
        ...(recorded && earlier.findings.length === 0
            ? [missing("once", `this clip is already recorded as posted on ${platform}`)]
            : []),
        ...who.findings,
        ...rules.findings,
        ...fieldFindings(fields),
        ...publisher.validate(file, content, account),
        ...(studio?.faults(caption) ?? []).map((fault) => ({ rule: "studio", ...fault })),
    ];

    if (content.disclosure === null) {
        findings.push(
            missing(
                "disclosure",
                `${profile?.program ?? "The programme"} pays for clips. Choose how the post is labelled: ${DISCLOSURES.join(", ")}. The sites want a paid post labelled.`
            )
        );
    } else if (pays && content.disclosure === "none") {
        findings.push(check("disclosure", "the programme pays, and this post carries no label for that"));
    }

    if (caption.trim() === "") {
        findings.push(check("caption", "the caption is empty"));
    }

    // A video of many clips has its own title, and its text names every streamer. The notes of one clip say nothing about it.
    const clipNotes = request.caption === undefined && !video ? (made?.notes ?? []) : [];
    findings.push(...clipNotes.map((note) => check("caption", note)));

    if (at !== null && !due) {
        const ahead = Date.parse(at) - deps.host.now();

        if (ahead < MIN_AHEAD_MS || ahead > MAX_AHEAD_MS) {
            findings.push(missing("time", `${when(at)} is past, too close or more than a year away`));
        } else if (!schedules) {
            const note = publisher.capabilities.posts
                ? `this Mac posts it on ${when(at)}: it must be awake and ${toolCommand("daemon")} must run`
                : `this Mac reminds you on ${when(at)} to post it by hand`;
            findings.push(check("time", note));
        }
    }

    if (!version && lastChangeOf(clip) > statSync(movie).mtimeMs) {
        findings.push(check("export", "the clip was changed after this movie was exported"));
    }

    const seconds = file.durationSec ?? 0;

    if (content.madeByAi.made) {
        const why = content.madeByAi.reason ? `: ${content.madeByAi.reason}` : "";
        findings.push(check("ai", `the post is labelled as made by AI${why}`));
    }

    if (coverSec > 0 && coverSec >= seconds) {
        findings.push(missing("cover", `the cover is at ${coverSec} s, and the clip has ${seconds.toFixed(1)} s`));
    }

    const url = channel.accounts.find((item) => item.platform === platform)?.url ?? null;
    return {
        content,
        sha,
        changes: earlier.changes ?? false,
        preview: {
            clipId,
            channelId,
            channelName: channel.name,
            platform,
            publisher: publisher.id,
            publisherTitle: publisher.title,
            posts: publisher.capabilities.posts,
            movie,
            version: version && {
                ...{ level: version.level, title: version.title, say: version.say, isMade: version.isMade },
            },
            durationSec: file.durationSec,
            bytes: file.bytes,
            picture: await deps.picture({ clipId, movie, atSec: coverSec < seconds ? coverSec : 0, signal }),
            coverSec,
            account: account ? { name: account.name, handle: account.handle, url: account.url ?? url } : null,
            title,
            tags,
            caption,
            hashtags: hashtagsOf(caption),
            counters: textCounters({ platform, title, caption, tags, premium: account?.facts.premium === true }),
            at,
            waits: at === null ? null : schedules ? "site" : "mac",
            disclosure: content.disclosure,
            madeByAi: content.madeByAi,
            fields,
            findings,
            ready: findings.every((finding) => finding.status !== "missing"),
            resumes: earlier.resumes,
            consent: [
                ...publisher.consent(content),
                ...(at !== null && !schedules && publisher.capabilities.posts
                    ? ["More than 30 minutes after its time it is not sent, and you are asked."]
                    : []),
            ],
            cost: publisher.cost(content),
            afterwards: publisher.afterwards(content),
            fingerprint,
        },
    };
}
