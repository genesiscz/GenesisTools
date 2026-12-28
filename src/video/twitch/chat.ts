import { abortableSleep, createWindowLimiter } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { ChatMessage, ChatReader } from "../clips/types";
import { gql, literal, PAGING_CLIENT_ID, TwitchApiError } from "./api";

/**
 * Twitch lets one address run about 100 comment queries in 10 s and then answers HTTP 200 with an EMPTY page and
 * "nothing follows" (measured 2026-12-28: at 10 a second the first lost page was query 101; 8 a second lost none).
 * So an empty page is never taken as the end of the chat without proof, and one process asks at most 90 in 10 s.
 */
const paceComments = createWindowLimiter({ limit: 90, windowMs: 10_000 });
/** A little longer than Twitch's window of 10 s. */
const LIMITED_WAIT_MS = 10_500;
const LIMITED_RETRIES = 6;

const nodeSchema = z.object({
    id: z.string(),
    contentOffsetSeconds: z.number(),
    createdAt: z.string(),
    commenter: z.object({ id: z.string(), displayName: z.string() }).nullish(),
    message: z.object({
        fragments: z.array(z.object({ text: z.string(), emote: z.object({ emoteID: z.string() }).nullish() })),
    }),
});

const connectionSchema = z.object({
    edges: z.array(z.object({ cursor: z.string().nullish(), node: nodeSchema })),
    pageInfo: z.object({ hasNextPage: z.boolean() }),
});

const commentsSchema = z.object({
    video: z
        .object({
            comments: connectionSchema.nullish(),
            /** A place known to hold messages, asked beside an empty page. */
            canary: z.object({ edges: z.array(z.unknown()) }).nullish(),
        })
        .nullish(),
});

type Page = z.infer<typeof connectionSchema>;

const FIELDS =
    "edges { cursor node { id contentOffsetSeconds createdAt commenter { id displayName } message { fragments { text emote { emoteID } } } } } pageInfo { hasNextPage }";

/**
 * One page, or an error. An empty one is asked for again beside a place that has messages: when that place answers and
 * the page does not, the chat really ends there; when both are empty, Twitch limits this address and the reader waits.
 */
async function fetchPage({
    vodId,
    position,
    knownSec,
    followsPage,
    wait,
    signal,
}: {
    vodId: string;
    position: string;
    /** A second of the recording that answered with messages before, or null before any did. */
    knownSec: number | null;
    /** True for a cursor page: the page before promised more, so it cannot be empty. */
    followsPage: boolean;
    wait: typeof abortableSleep;
    signal?: AbortSignal;
}): Promise<Page> {
    let isDoubted = false;

    for (let attempt = 0; attempt <= LIMITED_RETRIES; attempt++) {
        await paceComments(signal);
        const canary =
            isDoubted && knownSec !== null
                ? ` canary: comments(contentOffsetSeconds: ${knownSec}) { edges { node { id } } }`
                : "";
        const { video } = await gql({
            query: `query { video(id: ${literal(vodId)}) { comments(${position}) { ${FIELDS} }${canary} } }`,
            pick: commentsSchema,
            clientId: PAGING_CLIENT_ID,
            signal,
        });

        if (!video?.comments) {
            throw new TwitchApiError(`Twitch gives no chat replay for VOD ${vodId}`, 404);
        }

        if (video.comments.edges.length > 0) {
            return video.comments;
        }

        const proven = !followsPage && isDoubted && (video.canary?.edges.length ?? 0) > 0;
        /** Without a place known to hold messages, three empty answers spread over 20 s are the proof. */
        const unprovable = !followsPage && knownSec === null && attempt >= 2;

        if (proven || unprovable) {
            return video.comments;
        }

        // The first repeat of a page at an offset goes at once, because the place beside it decides.
        if (!followsPage && knownSec !== null && !isDoubted) {
            isDoubted = true;
            continue;
        }

        isDoubted = true;
        logger.debug({ vod: vodId, attempt }, "[video] Twitch answered an empty chat page; waiting out its limit");
        await wait(LIMITED_WAIT_MS, signal);
    }

    throw new TwitchApiError(
        `Twitch limits this address: it kept answering empty chat pages for VOD ${vodId}. Run the command again later, it goes on where it stopped.`,
        429
    );
}

/** The chat replay of a VOD, about 57 messages a page. The first page of a range starts a little before the range. */
export function openTwitchChat(
    vodId: string,
    { wait = abortableSleep }: { wait?: typeof abortableSleep } = {}
): ChatReader {
    let knownSec: number | null = null;
    return {
        // Every stretch costs a page that starts before it, so short ones would read a quiet chat many times over.
        stretchSec: 300,
        read: async ({ fromSec, toSec, signal }) => {
            const messages = new Map<string, ChatMessage>();
            const seen = new Set<string>();
            let position = `contentOffsetSeconds: ${Math.floor(fromSec)}`;
            let followsPage = false;

            for (;;) {
                const { edges, pageInfo } = await fetchPage({ vodId, position, knownSec, followsPage, wait, signal });

                for (const { node } of edges) {
                    knownSec ??= Math.floor(node.contentOffsetSeconds);

                    if (node.contentOffsetSeconds >= fromSec && node.contentOffsetSeconds < toSec) {
                        const { fragments } = node.message;
                        messages.set(node.id, {
                            id: node.id,
                            offsetSec: node.contentOffsetSeconds,
                            sentAt: node.createdAt,
                            type: "message",
                            user: node.commenter ? { id: node.commenter.id, name: node.commenter.displayName } : null,
                            text: fragments.map(({ text }) => text).join(""),
                            emotes: fragments.flatMap(({ text, emote }) =>
                                emote ? [{ id: emote.emoteID, name: text }] : []
                            ),
                        });
                    }
                }

                const last = edges.at(-1);

                if (!pageInfo.hasNextPage || !last || last.node.contentOffsetSeconds >= toSec) {
                    return [...messages.values()].sort((a, b) => a.offsetSec - b.offsetSec);
                }

                if (!last.cursor || seen.has(last.cursor)) {
                    throw new TwitchApiError(
                        `Twitch says more chat of VOD ${vodId} follows, but names no new cursor to reach it`,
                        null
                    );
                }

                seen.add(last.cursor);
                position = `after: ${literal(last.cursor)}`;
                followsPage = true;
            }
        },
    };
}
