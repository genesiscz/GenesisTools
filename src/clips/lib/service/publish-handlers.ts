import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { readPaused } from "../auto";
import { type ClipChannel, changeChannels, readChannels } from "../channels";
import { connectAccount, disconnectAccount, listPublishers } from "../publishers/accounts";
import type { PostingDeps } from "../publishers/deps";
import { planFacts } from "../publishers/plan-facts";
import { changePlan } from "../publishers/plan-run";
import { viewOf } from "../publishers/post-place";
import { previewPost } from "../publishers/post-preview";
import { listPosts, type PostRecord, readPost } from "../publishers/post-record";
import { finishByHand, forgetPost, refreshPosts, startPost } from "../publishers/posting";
import { publisherById } from "../publishers/registry";
import { addChannel } from "../publishing";
import { slugOf } from "../slug";
import type { HandlerContext } from "./handlers";
import { postName } from "./job-names";
import { POST_JOBS } from "./job-rules";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS, type clipsApi } from "./protocol";

/** A window asks for a preview on every change of the caption, and TikTok allows 20 of these calls a minute. */
const ACCOUNT_MAX_AGE_MS = 30_000;

type PublishMethod =
    | "channel.add"
    | "publisher.list"
    | "publisher.connect"
    | "publisher.disconnect"
    | "post.preview"
    | "post.start"
    | "post.move"
    | "post.cancel"
    | "post.status"
    | "post.finish"
    | "post.forget";

/** Posting for the window. A post starts only with `confirmed: true` and the fingerprint of the shown preview. */
export function publishHandlers({
    jobs,
    changed,
    posting,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    posting: PostingDeps;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, PublishMethod> {
    const seen = async (records: readonly PostRecord[]) => {
        const now = posting.host.now();
        const facts = planFacts({ records, jobs: jobs.list(), now, paused: await readPaused() });
        return records.map((record) => viewOf(record, facts));
    };
    const one = async (record: PostRecord) => {
        const [post] = await seen([record]);
        return { post };
    };
    return {
        "channel.add": ({ name, accounts }) => {
            const known = new Set(readChannels().channels.map(({ id }) => id));
            const slug = slugOf(name) || "channel";
            let id = slug;

            for (let next = 2; known.has(id); next++) {
                id = `${slug}-${next}`;
            }

            const channel: ClipChannel = { id, name, scope: { kind: "mixed" }, accounts };
            changeChannels((file) => addChannel(file, channel));
            changed({ what: "channels", id });
            return { channel };
        },
        "publisher.list": async () => ({ publishers: await listPublishers(posting) }),
        "publisher.connect": ({ publisher, channelId, platform, method, values }, { by }) => {
            const { title, platforms } = publisherById(posting.publishers, publisher);
            const place = platform ?? platforms[0];
            return {
                job: jobs.add({
                    kind: "publisher.connect",
                    label: `Signing in to ${title}`,
                    target: { url: `${channelId}/${place}` },
                    by: by(),
                    run: async ({ signal, progress }) => {
                        const request = { publisher, channelId, platform: place, method, values };
                        await connectAccount(posting, request, { signal, say: (message) => progress(null, message) });
                        changed({ what: "channels", id: channelId });
                        return null;
                    },
                }),
            };
        },
        "publisher.disconnect": async ({ channelId, platform }) => {
            const removed = await disconnectAccount(posting, { channelId, platform });
            changed({ what: "channels", id: channelId });
            return { removed };
        },
        "post.preview": async (request, { signal }) => {
            const { preview } = await previewPost(posting, request, signal, { accountMaxAgeMs: ACCOUNT_MAX_AGE_MS });
            return { preview };
        },
        "post.start": ({ confirmed: _, ...request }, { by }) => {
            const { clipId, channelId, platform } = request;
            // What he cancels after this click stays cancelled, also when the job starts later.
            let before = readPost(clipId, platform);
            return {
                job: jobs.add({
                    kind: "post.start",
                    label: postName(clipId, platform),
                    target: { clipId, url: platform },
                    by: by(),
                    run: async ({ signal, progress }) => {
                        try {
                            await startPost(posting, request, { signal, progress }, { seen: before });
                        } finally {
                            // "Stop all" keeps this job, and after "Go on" it goes on from what is there now.
                            before = readPost(clipId, platform);
                            changed({ what: "clip", id: clipId });
                            changed({ what: "channels", id: channelId });
                        }

                        return { clipId };
                    },
                }),
            };
        },
        "post.move": async ({ clipId, platform, at }, { signal }) => {
            const post = await changePlan(posting, { clipId, platform, at, signal });
            changed({ what: "clip", id: clipId });
            return one(post);
        },
        "post.cancel": async ({ clipId, platform }, { signal }) => {
            const open = jobs
                .list()
                .filter(
                    ({ kind, target }) => POST_JOBS.has(kind) && target.clipId === clipId && target.url === platform
                )
                .filter(({ state }) => state === "queued" || state === "running");
            const endJobs = () => open.map(({ id }) => jobs.cancel(id));

            if (open.length > 0 && !readPost(clipId, platform)) {
                // A click a moment ago: its run has written nothing yet, and it asks before it does.
                endJobs();
                throw new RpcError(CLIPS_ERRORS.refused, "It was stopped before anything was sent.");
            }

            const post = await changePlan(posting, { clipId, platform, at: null, signal });
            // The word stands in the record already, so the run ends by itself. This only ends it sooner.
            endJobs();

            changed({ what: "clip", id: clipId });
            return one(post);
        },
        "post.status": async ({ clipId, ask }, { signal }) => {
            if (!ask) {
                return { posts: await seen(listPosts(clipId)) };
            }

            const posts = await refreshPosts(posting, { clipId, signal });
            changed({ what: "channels", id: null });
            return { posts: await seen(posts) };
        },
        "post.finish": async ({ clipId, platform, url }) => {
            const post = await finishByHand(clipId, platform, url);
            changed({ what: "clip", id: clipId });
            changed({ what: "channels", id: post.channelId });
            return one(post);
        },
        "post.forget": async ({ clipId, platform }) => {
            const post = await forgetPost(clipId, platform);
            changed({ what: "clip", id: clipId });
            return one(post);
        },
    };
}
