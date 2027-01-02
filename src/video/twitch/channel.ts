import { z } from "zod";
import { readChatCommands } from "../channel/chat-bots";
import { fetchSourceJson, panelLinks, readSource, uniqueLinks } from "../channel/source";
import type { ChannelProfile, FailedSource } from "../channel/types";
import { gql, literal, TwitchApiError } from "./api";

const text = z.string().nullish();

const userSchema = z.object({
    user: z
        .object({
            login: z.string(),
            displayName: z.string(),
            description: text,
            createdAt: text,
            followers: z.object({ totalCount: z.number() }).nullish(),
            roles: z.object({ isPartner: z.boolean().nullish() }).nullish(),
            stream: z.object({ id: z.string() }).nullish(),
            channel: z
                .object({ socialMedias: z.array(z.object({ title: z.string(), url: z.string() })).nullish() })
                .nullish(),
            /** A panel that is no text panel (an extension) answers an empty object. */
            panels: z.array(z.object({ title: text, description: text, linkURL: text }).nullable()).nullish(),
            lastBroadcast: z.object({ startedAt: text, title: text }).nullish(),
        })
        .nullish(),
});

/** An unknown channel answers `{}`. */
const trackerSchema = z.object({ avg_viewers: z.number().nullish(), minutes_streamed: z.number().nullish() });

export async function readTwitchChannel(name: string, signal?: AbortSignal): Promise<ChannelProfile> {
    const { user } = await gql({
        query: `query { user(login: ${literal(name)}) { login displayName description createdAt followers { totalCount } roles { isPartner } stream { id } channel { socialMedias { title url } } panels { ... on DefaultPanel { title description linkURL } } lastBroadcast { startedAt title } } }`,
        pick: userSchema,
        signal,
    });

    if (!user) {
        throw new TwitchApiError(`Twitch has no channel "${name}", or it is banned`, 404);
    }

    const failed: FailedSource[] = [];
    const [tracker, commands] = await Promise.all([
        readSource({
            failed,
            source: "TwitchTracker",
            fallback: null,
            read: () =>
                fetchSourceJson({
                    url: `https://twitchtracker.com/api/channels/summary/${encodeURIComponent(user.login)}`,
                    schema: trackerSchema,
                    signal,
                }),
            signal,
        }),
        readChatCommands({ name: user.login, failed, signal }),
    ]);
    const panels = (user.panels ?? []).flatMap((panel) =>
        panel
            ? [
                  {
                      title: panel.title ?? "",
                      text: panel.description ?? "",
                      link: panel.linkURL ?? null,
                      updatedAt: null,
                  },
              ]
            : []
    );
    const socials = (user.channel?.socialMedias ?? []).map(({ title, url }) => ({
        from: "social" as const,
        label: title,
        url,
    }));
    return {
        site: "twitch",
        channel: user.login,
        url: `https://www.twitch.tv/${user.login}`,
        displayName: user.displayName,
        description: user.description || null,
        followers: user.followers?.totalCount ?? null,
        verified: user.roles?.isPartner ?? null,
        createdAt: user.createdAt ?? null,
        live: Boolean(user.stream),
        lastStreamAt: user.lastBroadcast?.startedAt ?? null,
        lastTitle: user.lastBroadcast?.title ?? null,
        avgViewers30d: tracker?.avg_viewers ?? null,
        hoursStreamed30d:
            typeof tracker?.minutes_streamed === "number" ? Math.round(tracker.minutes_streamed / 60) : null,
        links: uniqueLinks([...socials, ...panels.flatMap(panelLinks)]),
        panels: panels
            .filter((panel) => panel.title || panel.text)
            .map(({ title, text: body, updatedAt }) => ({ title, text: body, updatedAt })),
        chatRules: null,
        commands,
        failed,
        fetchedAt: new Date().toISOString(),
    };
}
