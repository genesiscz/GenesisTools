import { z } from "zod";
import { readChatCommands } from "../channel/chat-bots";
import { panelLinks, readSource, uniqueLinks } from "../channel/source";
import type { ChannelLink, ChannelProfile, FailedSource } from "../channel/types";
import { API_ROOT, getKickJson, kickTimeSchema, listKickVods } from "./api";

const text = z.string().nullish();

const channelSchema = z.object({
    slug: z.string(),
    followers_count: z.coerce.number().nullish(),
    verified: z.unknown(),
    user: z.object({
        username: z.string(),
        bio: text,
        instagram: text,
        twitter: text,
        youtube: text,
        discord: text,
        tiktok: text,
        facebook: text,
    }),
    chatroom: z.object({ created_at: kickTimeSchema.nullish() }).nullish(),
    livestream: z.object({ start_time: kickTimeSchema, session_title: text, is_live: z.boolean() }).nullish(),
});

const panelsSchema = z.array(z.object({ title: text, description: text, link: text, updated_at: text }));
const rulesSchema = z.object({ data: z.object({ rules: text }) });

/** The profile fields that hold a name on another site, or its URL. */
const SOCIAL_URLS: Partial<Record<keyof z.infer<typeof channelSchema>["user"], (name: string) => string>> = {
    instagram: (name) => `https://www.instagram.com/${name}`,
    twitter: (name) => `https://x.com/${name}`,
    youtube: (name) => `https://www.youtube.com/${name.startsWith("@") || name.includes("/") ? name : `@${name}`}`,
    discord: (name) => `https://discord.gg/${name}`,
    tiktok: (name) => `https://www.tiktok.com/@${name.replace(/^@/, "")}`,
    facebook: (name) => `https://www.facebook.com/${name}`,
};

export async function readKickChannel(name: string, signal?: AbortSignal): Promise<ChannelProfile> {
    const url = `${API_ROOT}/channels/${encodeURIComponent(name)}`;
    const channel = await getKickJson({ url, schema: channelSchema, signal });
    const failed: FailedSource[] = [];
    const [panels, chatRules, vods, commands] = await Promise.all([
        readSource({
            failed,
            source: "Kick panels",
            fallback: [],
            read: () => getKickJson({ url: `${url}/links`, schema: panelsSchema, signal }),
            signal,
        }),
        readSource({
            failed,
            source: "Kick chat rules",
            fallback: null,
            read: async () => {
                const { data } = await getKickJson({ url: `${url}/chatroom/rules`, schema: rulesSchema, signal });
                return data.rules?.trim() || null;
            },
            signal,
        }),
        readSource({
            failed,
            source: "Kick VODs",
            fallback: [],
            read: () => listKickVods(name, signal),
            signal,
        }),
        readChatCommands({ name, failed, signal }),
    ]);
    const socials = Object.entries(SOCIAL_URLS).flatMap(([field, toUrl]): ChannelLink[] => {
        const value = channel.user[field as keyof typeof SOCIAL_URLS];
        return value ? [{ from: "social", label: field, url: /^https?:/.test(value) ? value : toUrl(value) }] : [];
    });
    const texts = panels.map((panel) => ({
        title: panel.title ?? "",
        text: panel.description ?? "",
        link: panel.link ?? null,
        updatedAt: panel.updated_at ?? null,
    }));
    const { livestream } = channel;
    return {
        site: "kick",
        channel: channel.slug,
        url: `https://kick.com/${channel.slug}`,
        displayName: channel.user.username,
        description: channel.user.bio || null,
        followers: channel.followers_count ?? null,
        verified: Boolean(channel.verified),
        // Kick names no creation time of the channel itself; its chat room is made with it.
        createdAt: channel.chatroom?.created_at ?? null,
        live: livestream?.is_live ?? false,
        lastStreamAt: livestream?.start_time ?? vods[0]?.startedAt ?? null,
        lastTitle: livestream?.session_title ?? vods[0]?.title ?? null,
        avgViewers30d: null,
        hoursStreamed30d: null,
        links: uniqueLinks([...socials, ...texts.flatMap(panelLinks)]),
        panels: texts
            .filter((panel) => panel.title || panel.text)
            .map(({ title, text: body, updatedAt }) => ({ title, text: body, updatedAt })),
        chatRules,
        commands,
        failed,
        fetchedAt: new Date().toISOString(),
    };
}
