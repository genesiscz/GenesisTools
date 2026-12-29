import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { AUDIENCES, type Audience } from "../../audience/levels";
import { CLIP_PLATFORMS, type ClipChannel, changeChannels, readChannels } from "../../channels";
import { listPublications } from "../../publishers/publications";
import { addChannel, editChannel, parseAccount, setAccountAudience } from "../../publishing";
import type { AgentArea } from "../area";

const accounts = z.partialRecord(z.enum(CLIP_PLATFORMS), z.string().url());

export interface ChannelRow {
    id: string;
    name: string;
    /** Whose clips it takes. */
    takes: string;
    accounts: Record<string, string>;
    /** Who watches an account, when somebody said it. */
    watchedBy: Record<string, string>;
    /** The accounts that a publisher is signed in to. */
    signedIn: string[];
    published: number;
}

/** How many clips went out to each channel, from one read of the publications. */
export function publishedByChannel(
    publications: ReadonlyArray<{ channelId: string }> = listPublications()
): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();

    for (const { channelId } of publications) {
        counts.set(channelId, (counts.get(channelId) ?? 0) + 1);
    }

    return counts;
}

function rowOf(channel: ClipChannel, published: ReadonlyMap<string, number>): ChannelRow {
    const { scope } = channel;
    return {
        id: channel.id,
        name: channel.name,
        takes: scope.kind === "mixed" ? "clips of anybody" : `only ${scope.kind} ${scope.slug}`,
        accounts: Object.fromEntries(channel.accounts.map((account) => [account.platform, account.url])),
        watchedBy: Object.fromEntries(
            channel.accounts.flatMap(({ platform, audience }) => (audience ? [[platform, audience]] : []))
        ),
        signedIn: channel.accounts.filter((account) => account.connection).map((account) => account.platform),
        published: published.get(channel.id) ?? 0,
    };
}

function rows(): ChannelRow[] {
    const published = publishedByChannel();
    return readChannels().channels.map((channel) => rowOf(channel, published));
}

function rowNamed(id: string): ChannelRow {
    const channel = readChannels().channels.find((item) => item.id === id);

    if (!channel) {
        throw new Error(`The channel ${id} was not saved`);
    }

    return rowOf(channel, publishedByChannel());
}

const accountsOf = (urls: Record<string, string> = {}) =>
    Object.entries(urls).map(([platform, url]) => parseAccount(`${platform}=${url}`, CLIP_PLATFORMS));

interface NewChannel {
    name: string;
    streamer?: string;
    client?: string;
    agreement?: string;
    accounts?: Record<string, string>;
}

function scopeOf({ streamer, client, agreement }: NewChannel): ClipChannel["scope"] {
    if (streamer && client) {
        throw new Error("A channel belongs to one streamer or to one client, not to both");
    }

    if (streamer) {
        return { kind: "streamer", slug: streamer };
    }

    if (client) {
        if (!agreement) {
            throw new Error("What was agreed with the client? Give it as agreement");
        }

        return { kind: "client", slug: client, agreement };
    }

    return { kind: "mixed" };
}

/** Where clips go: the channels with their accounts. */
export const channelsArea: AgentArea = {
    name: "channels",
    about: "The channels that clips go to, with their accounts on TikTok, Instagram, YouTube and Facebook.",
    methods: [
        defineMethod({
            name: "list",
            params: z.object({}).strict(),
            result: z.unknown(),
            resultName: "{ id, name, takes, accounts, watchedBy, signedIn, published }[]",
            doc: "The channels: whose clips each one takes, its accounts, which of them a publisher is signed in to, and how many clips went out.",
            effect: "read",
        }),
        defineMethod({
            name: "add",
            params: z
                .object({
                    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "small letters, numbers and dashes"),
                    options: z
                        .object({
                            name: z.string().min(1),
                            streamer: z.string().optional(),
                            client: z.string().optional(),
                            agreement: z.string().optional(),
                            accounts: accounts.optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["id", "options"],
            result: z.unknown(),
            resultName: "the row of list()",
            doc: 'Adds a channel: add("my-clips", { name: "My Clips", accounts: { tiktok: "https://www.tiktok.com/@my-clips" } }). With streamer it takes only his clips, as some programmes ask for; with client and agreement it is run for a client; else it takes clips of anybody.',
            effect: "reversible",
        }),
        defineMethod({
            name: "edit",
            params: z
                .object({
                    id: z.string(),
                    change: z
                        .object({
                            name: z.string().min(1).optional(),
                            accounts: accounts.optional(),
                            remove: z.array(z.enum(CLIP_PLATFORMS)).optional(),
                            watchedBy: z.partialRecord(z.enum(CLIP_PLATFORMS), z.enum(AUDIENCES).nullable()).optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["id", "change"],
            result: z.unknown(),
            resultName: "the row of list()",
            doc: 'Changes the name of a channel, sets accounts, or removes some of them. watchedBy says who watches an account: { youtube: "every-app" }. A clip on a more open level goes there in a stricter version, and the clip does not change; null takes it back.',
            effect: "reversible",
        }),
    ],
    calls: () => ({
        list: () => rows(),
        add: (id: string, options: NewChannel) => {
            const channel = { id, name: options.name, scope: scopeOf(options), accounts: accountsOf(options.accounts) };
            changeChannels((file) => addChannel(file, channel));
            return rowNamed(id);
        },
        edit: (
            id: string,
            change: {
                name?: string;
                accounts?: Record<string, string>;
                remove?: string[];
                watchedBy?: Record<string, Audience | null>;
            }
        ) => {
            const { name, remove, watchedBy = {} } = change;
            changeChannels((file) =>
                editChannel(file, id, {
                    name,
                    accounts: accountsOf(change.accounts),
                    removeAccounts: remove,
                })
            );

            for (const [platform, level] of Object.entries(watchedBy)) {
                changeChannels((file) => setAccountAudience(file, { channelId: id, platform, level }));
            }

            return rowNamed(id);
        },
    }),
};
