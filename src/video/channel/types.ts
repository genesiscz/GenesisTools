export type ChannelSite = "kick" | "twitch" | "youtube";

export interface ChannelLink {
    /** `social`: a field of the profile. `panel`: a link in, or behind, a profile panel. */
    from: "social" | "panel";
    label: string;
    url: string;
}

export interface ChannelPanel {
    title: string;
    text: string;
    updatedAt: string | null;
}

export interface ChatCommand {
    /** The chat bot's name, such as `StreamElements`. */
    bot: string;
    /** As a viewer types it, with its `!`. */
    command: string;
    reply: string;
    /** The public list the command was read from. */
    url: string;
    updatedAt: string | null;
}

/** A source that could not be read; what it holds is then missing in the profile, not absent on the site. */
export interface FailedSource {
    source: string;
    error: string;
}

/** What a channel says about itself. Null and an empty list mean "not said", unless `failed` names the source. */
export interface ChannelProfile {
    site: ChannelSite;
    /** The name in the channel's URL. */
    channel: string;
    url: string;
    displayName: string | null;
    description: string | null;
    followers: number | null;
    /** Kick's checkmark, Twitch's partner role; null for YouTube, whose page is not read for it. */
    verified: boolean | null;
    /** An ISO time, or a day where the site names no more (YouTube). */
    createdAt: string | null;
    live: boolean | null;
    lastStreamAt: string | null;
    lastTitle: string | null;
    /** The last 30 days, from TwitchTracker; no source is known for Kick and YouTube. */
    avgViewers30d: number | null;
    hoursStreamed30d: number | null;
    links: ChannelLink[];
    panels: ChannelPanel[];
    chatRules: string | null;
    /** The public commands of the chat bots that know a channel of this name; switched-off ones are left out. */
    commands: ChatCommand[];
    failed: FailedSource[];
    fetchedAt: string;
}
