import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import { buildActivity } from "../../../activity";
import { readTyped } from "../../../browse/input";
import { knownStreamers } from "../../../browse/known";
import { BrowseError, type BrowseSources, siteSay } from "../../../browse/sources";
import { createTake, listTakes, readTake, runTake, type TakeDeps } from "../../../browse/takes";
import type { TypedItem } from "../../../browse/types";
import { watchChannel } from "../../../browse/watch";
import { readCandidates } from "../../../candidates";
import { type Clip, clipRows } from "../../../clip";
import { changeCompilation, startCompilation } from "../../../compilation/edit-plan";
import { readCompilation } from "../../../compilation/store";
import { cutCandidate } from "../../../cut";
import { type Actor, actorSchema } from "../../../decision";
import { addRangeCandidate } from "../../../range-candidate";
import { providerOfUrl, vodKey, vodSourceOf } from "../../../sites";
import { streamTitle } from "../../../stream-title";
import type { TickDeps } from "../../../tick";
import type { HandlerContext, HandlerDeps } from "../../handlers";
import type { JobQueue } from "../../jobs";
import { type Changed, CLIPS_ERRORS, type clipsApi } from "../../protocol";
import type { BrowseAddress } from "./protocol";

/** So many addresses of one field are asked of their sites, and so many at once; the others stand by their address. */
const MOST_ASKED = 20;
const ASKED_AT_ONCE = 3;

type BrowseMethodName =
    | "browse.known"
    | "browse.find"
    | "browse.clips"
    | "browse.streams"
    | "browse.locked"
    | "browse.play"
    | "browse.take"
    | "browse.takes"
    | "browse.retry"
    | "browse.watch";

async function told<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof BrowseError) {
            throw new RpcError(CLIPS_ERRORS.refused, error.message);
        }

        throw error;
    }
}

/** What an address is, asked of its site when it is one of the two that Browse lists. */
async function addressOf(
    { kind, url, line }: TypedItem,
    here: ReadonlyMap<string, string>,
    sources: BrowseSources,
    signal: AbortSignal
): Promise<BrowseAddress | { line: string; why: string }> {
    const site = providerOfUrl(url);
    const row = { kind, url, title: url, thumbnail: null, durationSec: null, clipId: here.get(url) ?? null };

    if (!site) {
        return { ...row, locked: null };
    }

    const provider = sources.providers[site];

    try {
        const target = provider.parseTarget(url);

        if (target.kind === "clip") {
            const clip = await provider.fetchClip(target.id, signal);
            return {
                ...row,
                url: clip.pageUrl,
                title: clip.title,
                thumbnail: clip.thumbnailUrl,
                durationSec: clip.durationSec,
                clipId: here.get(clip.pageUrl) ?? row.clipId,
                locked: null,
            };
        }

        if (target.kind === "vod") {
            const vod = await provider.fetchVod(target.id, signal);
            const locked = await sources.locked(site, vod.id, signal);
            return { ...row, title: streamTitle(vod.title), durationSec: vod.durationSec, locked };
        }
    } catch (error) {
        signal.throwIfAborted();
        logger.debug({ error, url }, "[clips] browse: an address did not answer");
        return { line, why: siteSay({ error, site, channel: url }) };
    }

    return { ...row, locked: null };
}

export function browseHandlers({
    jobs,
    changed,
    clock,
    deps,
    prepareClip,
    sources,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    clock: TickDeps;
    deps: Pick<HandlerDeps, "addClip">;
    prepareClip: (clip: Clip, by: Actor) => void;
    sources: BrowseSources;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, BrowseMethodName> {
    const takeDeps: TakeDeps = {
        addClip: async (url, { by, signal }) => {
            const how = { by, mostSec: 600, transcribe: false, interactive: false, signal };
            return (await deps.addClip({ input: url, ...how })).clip;
        },
        cutPart: async (url, { fromSec, toSec }, { by, signal }) => {
            const vodId = vodKey(vodSourceOf(url));

            if (!readCandidates(vodId)) {
                await buildActivity({ url, signal });
            }

            const candidate = addRangeCandidate(vodId, fromSec, toSec);
            const how = { by, exact: true, transcribe: false, interactive: false, signal };
            return (await cutCandidate({ id: candidate.id, ...how })).clip;
        },
        prepare: prepareClip,
        startVideo: async (clipIds, { title, format }) =>
            startCompilation({ clipIds, format, ...(title ? { title } : {}) }).id,
        addToVideo: async (video, clipIds, before) => {
            const at = readCompilation(video).entries.findIndex(({ clipId }) => clipId === before);
            await changeCompilation(video, { op: "add", clipIds, ...(at >= 0 ? { at } : {}) });
            changed({ what: "compilation", id: video });
        },
        changed: () => changed({ what: "clip", id: null }),
    };
    const takeSchema = z.object({ takeId: z.string(), keys: z.array(z.string()).optional(), by: actorSchema });
    jobs.handle("browse.take", takeSchema, async ({ takeId, keys, by }, { signal, progress }) => {
        await runTake({ id: takeId, keys, by, signal, deps: takeDeps, progress });
        return {};
    });
    const takeJob = (takeId: string, label: string, by: Actor, keys?: string[]) =>
        jobs.add({
            kind: "browse.take",
            label,
            // A take and each retry of one part are their own job.
            key: `browse.take ${takeId} ${keys?.join(" ") ?? "all"}`,
            target: { url: takeId },
            params: { takeId, keys, by },
            by,
        });

    return {
        "browse.known": async () => ({ streamers: await knownStreamers() }),
        "browse.find": async ({ input }, { signal }) => {
            const typed = readTyped(input);
            const none = { found: [], missing: [], open: null, addresses: [], refused: [] };

            if (typed.kind === "empty") {
                return { typed: "empty", ...none };
            }

            if (typed.kind === "name") {
                return { typed: "name", ...none, ...(await sources.find(typed.name, signal)) };
            }

            if (typed.kind === "channel") {
                return { typed: "channel", ...none, open: { site: typed.site, channel: typed.channel } };
            }

            const here = new Map(
                clipRows().flatMap((row) =>
                    row.ok && row.value.source.url ? [[row.value.source.url, row.value.id] as const] : []
                )
            );
            const answers = await mapPool({
                items: typed.items.slice(0, MOST_ASKED),
                jobs: ASKED_AT_ONCE,
                signal,
                task: (item) => addressOf(item, here, sources, signal),
            });
            const rest = typed.items.slice(MOST_ASKED).map((item) => ({
                kind: item.kind,
                url: item.url,
                title: item.url,
                thumbnail: null,
                durationSec: null,
                clipId: here.get(item.url) ?? null,
                locked: null,
            }));
            return {
                typed: "addresses",
                ...none,
                addresses: [...answers.flatMap((answer) => ("url" in answer ? [answer] : [])), ...rest],
                refused: [...typed.refused, ...answers.flatMap((answer) => ("why" in answer ? [answer] : []))],
            };
        },
        "browse.clips": ({ site, channel, range, sort, cursor }, { signal }) =>
            told(async () => {
                const [page, head] = await Promise.all([
                    sources.clips({ site, channel, range, sort, cursor, signal }),
                    // The first page brings the head; a head that fails leaves the clips.
                    cursor
                        ? null
                        : sources.head(site, channel, signal).catch((error: unknown) => {
                              logger.debug({ error, site, channel }, "[clips] browse: a channel without a head");
                              return null;
                          }),
                ]);
                return { head, ...page };
            }),
        "browse.streams": ({ site, channel }, { signal }) =>
            told(async () => {
                const [streams, head] = await Promise.all([
                    sources.streams(site, channel, signal),
                    sources.head(site, channel, signal).catch((error: unknown) => {
                        logger.debug({ error, site, channel }, "[clips] browse: a channel without a head");
                        return null;
                    }),
                ]);
                return { head, streams: streams.map((stream) => ({ ...stream, title: streamTitle(stream.title) })) };
            }),
        "browse.locked": ({ site, id }, { signal }) =>
            told(async () => ({
                locked: await sources.locked(site, id, signal).catch((error: unknown) => {
                    throw new BrowseError(siteSay({ error, site, channel: id }), { cause: error });
                }),
            })),
        "browse.play": ({ site, id }, { signal }) =>
            told(async () => ({
                url: await sources.play(site, id, signal).catch((error: unknown) => {
                    throw new BrowseError(siteSay({ error, site, channel: id }), { cause: error });
                }),
            })),
        "browse.take": ({ want, items, title, format }, { by }) => {
            const actor = by();

            if (want === "moments") {
                const started = items.map((item) =>
                    jobs.add({
                        kind: "recording.open",
                        label: `Finding the moments of ${item.title}`,
                        target: { url: item.url },
                        params: { url: item.url },
                        by: actor,
                    })
                );
                return { takeId: null, jobs: started };
            }

            if (want === "part" && items.some((item) => !(item.toSec && item.fromSec !== undefined))) {
                throw new RpcError(CLIPS_ERRORS.refused, "Say from where to where the part goes.");
            }

            const take = createTake({ want, items, title, format });
            const many = items.length === 1 ? "one clip" : `${items.length} clips`;
            const label = want === "video" ? `Making a video of ${many}` : `Taking ${many}`;
            const job = takeJob(take.id, label, actor);
            return { takeId: take.id, jobs: [job] };
        },
        "browse.takes": () => ({ takes: listTakes() }),
        "browse.retry": ({ takeId, key }, { by }) => {
            const take = readTake(takeId);
            const item = take?.items.find((one) => one.key === key);

            if (!take || !item) {
                throw new RpcError(CLIPS_ERRORS.notFound, "This one is not there any more.");
            }

            return { job: takeJob(takeId, `Taking ${item.title} again`, by(), [key]) };
        },
        "browse.watch": async ({ site, channel }) => {
            const slug = await watchChannel({ site, channel }, clock, sources.providers);
            changed({ what: "streamer", id: slug });
            return { slug };
        },
    };
}
