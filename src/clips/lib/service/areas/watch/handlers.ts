import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { logger } from "@genesiscz/utils/logger";
import { listClips } from "../../../clip";
import { clipCards } from "../../../clip-cards";
import { forgetLearned, learnedOf } from "../../../learned";
import { listPosts } from "../../../publishers/post-record";
import { changeStreamerMemory } from "../../../streamer-memory";
import { joinStreamer, keepApart, separateStreamer } from "../../../streamer-names";
import { streamerPage, streamerRecordings, streamerRows } from "../../../streamer-pages";
import { type TickDeps, tick } from "../../../tick";
import { watchStreamer } from "../../../watch-change";
import type { HandlerContext } from "../../handlers";
import type { JobQueue } from "../../jobs";
import type { Changed, clipsApi } from "../../protocol";
import { workOn } from "../../work-asks";

type WatchMethod =
    | "streamers.list"
    | "streamer.watch"
    | "streamer.get"
    | "streamer.recordings"
    | "streamer.cutout"
    | "streamer.join"
    | "streamer.separate"
    | "streamer.apart"
    | "streamer.learned"
    | "streamer.forget";

/** The side list, the page of a streamer, and what happens when a stream ends. */
export function watchHandlers({
    jobs,
    changed,
    clock,
    checkPlans,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    clock: TickDeps;
    /** A planned post of this clip that needs another yes now says so. */
    checkPlans: (clipId: string, signal: AbortSignal, why: string) => Promise<void>;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, WatchMethod> {
    const cards = () => clipCards(listClips(), jobs);
    /** He chose something, so nobody waits a quarter of an hour for the next look. */
    const lookNow = async () => {
        try {
            // Not a part of the call: he may close the window, and the look goes on.
            const { removed } = await jobs.register.beside({ what: "Looks for new recordings" }, (signal) =>
                tick({ deps: clock, signal })
            );

            for (const id of removed) {
                changed({ what: "clip", id });
            }
        } catch (error) {
            logger.warn({ error }, "[clips] nobody could look for new recordings");
        }

        jobs.look();
        changed({ what: "streamer", id: null });
    };
    const told = async () => {
        changed({ what: "streamer", id: null });
        return { streamers: await streamerRows(cards()) };
    };
    /** Another streamer can mean other rules for a post, so each planned one hears of it now, not at its hour. */
    const renaming = async (change: () => void, signal: AbortSignal) => {
        const whose = () => new Map(listClips().map((clip) => [clip.id, clip.streamer]));
        const before = whose();
        change();
        const planned = new Set(listPosts().flatMap((post) => (post.plan ? [post.clipId] : [])));

        for (const [clipId, streamer] of whose()) {
            if (planned.has(clipId) && before.get(clipId) !== streamer) {
                await checkPlans(
                    clipId,
                    signal,
                    "The clip counts for another streamer now, so look at the post again and say yes to it."
                );
            }
        }
    };
    return {
        "streamers.list": async () => ({ streamers: await streamerRows(cards()) }),
        "streamer.watch": async ({ streamer, ...change }) => {
            const { watch } = await watchStreamer(streamer, change, clock);
            changed({ what: "streamer", id: streamer });

            if (watch) {
                void lookNow();
            }

            return { streamers: await streamerRows(cards()) };
        },
        "streamer.get": ({ streamer }) => streamerPage(streamer, cards()),
        "streamer.recordings": ({ streamer }) => ({
            recordings: streamerRecordings(streamer, cards(), (id) => workOn(jobs, id)),
        }),
        "streamer.cutout": ({ streamer, never }) => {
            changeStreamerMemory(streamer, () => ({ cutout: never ? "never" : "auto" }));
            changed({ what: "streamer", id: streamer });
            return streamerPage(streamer, cards());
        },
        "streamer.join": async ({ streamer, into }, { signal }) => {
            await renaming(() => joinStreamer(streamer, into), signal);
            return told();
        },
        "streamer.separate": async ({ streamer }, { signal }) => {
            await renaming(() => separateStreamer(streamer), signal);
            return told();
        },
        "streamer.apart": async ({ streamer, from }) => {
            keepApart(streamer, from);
            return told();
        },
        "streamer.learned": ({ streamer }) => ({ learned: learnedOf(streamer) }),
        "streamer.forget": ({ streamer, key }) => {
            const learned = forgetLearned(streamer, key);
            changed({ what: "streamer", id: streamer });
            return { learned };
        },
    };
}
