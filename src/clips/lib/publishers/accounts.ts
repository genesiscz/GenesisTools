import { z } from "zod";
import { type ChannelsFile, CLIP_PLATFORMS, type ClipChannel, changeChannels, readChannels } from "../channels";
import { findChannel } from "../publishing";
import { handleOf } from "../rules-check";
import type { PostingDeps } from "./deps";
import { PublisherError } from "./http";
import { publisherById } from "./registry";
import { connectMethodSchema, type Platform, publisherCapabilitiesSchema } from "./types";
import { forgetTokens, readApp, saveApp, saveTokens } from "./vault";

type Account = ClipChannel["accounts"][number];

export const publisherRowSchema = z.object({
    id: z.string(),
    title: z.string(),
    platforms: z.array(z.enum(CLIP_PLATFORMS)),
    capabilities: publisherCapabilitiesSchema,
    connectMethods: z.array(connectMethodSchema),
    /** What only the owner can do at the site, in order. */
    setup: z.array(z.string()),
    /** The fields of the app that are saved, so nobody types them twice. Names only. */
    savedAppFields: z.array(z.string()),
    connections: z.array(
        z.object({
            channelId: z.string(),
            platform: z.enum(CLIP_PLATFORMS),
            name: z.string(),
            handle: z.string().nullable(),
            connectedAt: z.string(),
            scopes: z.array(z.string()),
        })
    ),
});
export type PublisherRow = z.infer<typeof publisherRowSchema>;

/** Reads only what is saved. It asks no site and renews no login. */
export async function listPublishers(deps: PostingDeps): Promise<PublisherRow[]> {
    const { channels } = readChannels();
    return Promise.all(
        deps.publishers.map(async (publisher) => {
            const app = publisher.connectMethods.length > 0 ? await readApp(await deps.vault(), publisher.id) : null;
            return {
                id: publisher.id,
                title: publisher.title,
                platforms: [...publisher.platforms],
                capabilities: publisher.capabilities,
                connectMethods: [...publisher.connectMethods],
                setup: [...publisher.setup],
                savedAppFields: Object.keys(app ?? {}),
                connections: channels.flatMap((channel) =>
                    channel.accounts.flatMap(({ platform, connection }) =>
                        connection?.publisher === publisher.id
                            ? [
                                  {
                                      channelId: channel.id,
                                      platform,
                                      name: connection.name,
                                      handle: connection.handle,
                                      connectedAt: connection.connectedAt,
                                      scopes: connection.scopes,
                                  },
                              ]
                            : []
                    )
                ),
            };
        })
    );
}

function withAccount(file: ChannelsFile, channelId: string, platform: Platform, account: Account): ChannelsFile {
    return {
        ...file,
        channels: file.channels.map((channel) =>
            channel.id === channelId
                ? {
                      ...channel,
                      accounts: [
                          ...channel.accounts.filter((a) => a.platform !== platform),
                          // Another login changes nothing about who watches there.
                          {
                              ...channel.accounts.find((a) => a.platform === platform),
                              connection: undefined,
                              ...account,
                          },
                      ],
                  }
                : channel
        ),
    };
}

const PROFILE_PAGES: Partial<Record<Platform, (handle: string) => string>> = {
    tiktok: (handle) => `https://www.tiktok.com/@${handle}`,
    instagram: (handle) => `https://www.instagram.com/${handle}/`,
    youtube: (handle) => `https://www.youtube.com/@${handle}`,
    x: (handle) => `https://x.com/${handle}`,
};

export interface ConnectRequest {
    publisher: string;
    channelId: string;
    platform: Platform;
    method: string;
    values: Record<string, string>;
}

/** Signs a channel's account in. The tokens and the app's secret go into the vault, the name into channels.json. */
export async function connectAccount(
    deps: PostingDeps,
    request: ConnectRequest,
    { signal, say }: { signal: AbortSignal; say: (message: string) => void }
): Promise<Account> {
    const { channelId, platform } = request;
    const publisher = publisherById(deps.publishers, request.publisher);
    const method = publisher.connectMethods.find((item) => item.id === request.method);

    if (!method || !publisher.platforms.includes(platform)) {
        throw new Error(`${publisher.title} has no login "${request.method}" for ${platform}`);
    }

    const channel = findChannel(readChannels(), channelId);
    const vault = await deps.vault();
    const app = (await readApp(vault, publisher.id)) ?? {};
    const values: Record<string, string> = {};

    for (const field of method.fields) {
        const value = request.values[field.id]?.trim() || (field.ofApp ? app[field.id] : undefined);

        if (value) {
            values[field.id] = value;
        } else if (!field.optional) {
            throw new Error(`${field.label} is missing`);
        }
    }

    const current = channel.accounts.find((account) => account.platform === platform);
    const expected = current ? handleOf(current.url).slice(1) : null;
    const result = await publisher.connect({
        method: method.id,
        values,
        expectedHandle: expected,
        http: deps.http,
        host: deps.host,
        signal,
        say,
    });
    const { handle, name } = result.account;

    // A channel can be named by its number (youtube.com/channel/UC…) instead of its handle.
    const byNumber = expected === result.account.accountId;

    if (expected && handle && !byNumber && expected.toLowerCase() !== handle.toLowerCase()) {
        throw new PublisherError(
            `You signed in as @${handle}, but the ${platform} account of ${channel.name} is @${expected}. Nothing was saved.`,
            "stop",
            "other-account"
        );
    }

    if (!expected && !handle) {
        throw new PublisherError(
            `${publisher.title} did not tell the handle of ${name}. Add the account's address to the channel first.`,
            "stop",
            "no-handle"
        );
    }

    // Without a handle the site's own id is what tells two accounts apart. A new one needs a disconnect first.
    const before = current?.connection;

    if (!handle && before?.publisher === publisher.id && before.accountId !== result.account.accountId) {
        throw new PublisherError(
            `You signed in as ${name}, which is not the account that is connected to ${channel.name} for ${platform}. Nothing was saved. To change the account, disconnect it first.`,
            "stop",
            "other-account"
        );
    }

    if (!handle) {
        say(`${publisher.title} did not tell the handle. The shown name is ${name}: check that it is @${expected}.`);
    }

    const place = { publisher: publisher.id, channelId, platform };
    await saveTokens(vault, place, result.tokens);

    if (result.app) {
        await saveApp(vault, publisher.id, { ...app, ...result.app });
    }

    const account: Account = {
        platform,
        url: current?.url ?? PROFILE_PAGES[platform]?.(handle ?? "") ?? "",
        connection: {
            ...result.account,
            publisher: publisher.id,
            connectedAt: new Date(deps.host.now()).toISOString(),
        },
    };
    changeChannels((file) => withAccount(file, channelId, platform, account));
    return account;
}

/** Forgets the login. The account's address stays in the channel. */
export async function disconnectAccount(
    deps: PostingDeps,
    { channelId, platform }: { channelId: string; platform: Platform }
): Promise<boolean> {
    const account = findChannel(readChannels(), channelId).accounts.find((item) => item.platform === platform);

    if (!account?.connection) {
        return false;
    }

    await forgetTokens(await deps.vault(), { publisher: account.connection.publisher, channelId, platform });
    changeChannels((file) => withAccount(file, channelId, platform, { platform, url: account.url }));
    return true;
}
