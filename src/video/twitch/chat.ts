import { z } from "zod";
import type { ChatMessage, ChatReader } from "../clips/types";
import { gql, literal, PAGING_CLIENT_ID, TwitchApiError } from "./api";

const commentsSchema = z.object({
    video: z
        .object({
            comments: z
                .object({
                    edges: z.array(
                        z.object({
                            cursor: z.string().nullish(),
                            node: z.object({
                                id: z.string(),
                                contentOffsetSeconds: z.number(),
                                createdAt: z.string(),
                                commenter: z.object({ id: z.string(), displayName: z.string() }).nullish(),
                                message: z.object({
                                    fragments: z.array(
                                        z.object({
                                            text: z.string(),
                                            emote: z.object({ emoteID: z.string() }).nullish(),
                                        })
                                    ),
                                }),
                            }),
                        })
                    ),
                    pageInfo: z.object({ hasNextPage: z.boolean() }),
                })
                .nullish(),
        })
        .nullish(),
});

/** The chat replay of a VOD, about 57 messages a page. The first page of a range starts a little before the range. */
export function openTwitchChat(vodId: string): ChatReader {
    return {
        // Every stretch costs a page that starts before it, so short ones would read a quiet chat many times over.
        stretchSec: 300,
        read: async ({ fromSec, toSec, signal }) => {
            const messages = new Map<string, ChatMessage>();
            const seen = new Set<string>();
            let position = `contentOffsetSeconds: ${Math.floor(fromSec)}`;

            for (;;) {
                const { video } = await gql({
                    query: `query { video(id: ${literal(vodId)}) { comments(${position}) { edges { cursor node { id contentOffsetSeconds createdAt commenter { id displayName } message { fragments { text emote { emoteID } } } } } pageInfo { hasNextPage } } } }`,
                    pick: commentsSchema,
                    clientId: PAGING_CLIENT_ID,
                    signal,
                });

                if (!video?.comments) {
                    throw new TwitchApiError(`Twitch gives no chat replay for VOD ${vodId}`, 404);
                }

                const { edges, pageInfo } = video.comments;

                for (const { node } of edges) {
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
            }
        },
    };
}
