import type { ChatEmote, ChatMessage } from "../types";

export interface IrcLine {
    tags: Record<string, string>;
    /** `nick` of `nick!user@host`; empty when the server speaks. */
    nick: string;
    command: string;
    params: string[];
    trailing: string | null;
}

const ESCAPES: Record<string, string> = { ":": ";", s: " ", "\\": "\\", r: "\r", n: "\n" };
const CONTROL = String.fromCharCode(1);
const ACTION = `${CONTROL}ACTION `;

/** An IRCv3 line as Twitch sends it. */
export function parseIrcLine(line: string): IrcLine {
    let rest = line.replace(/\r?\n$/, "");
    const tags: Record<string, string> = {};

    if (rest.startsWith("@")) {
        const end = rest.indexOf(" ");

        for (const pair of rest.slice(1, end).split(";")) {
            const split = pair.indexOf("=");
            const key = split < 0 ? pair : pair.slice(0, split);
            const value = split < 0 ? "" : pair.slice(split + 1);
            tags[key] = value.replace(/\\(.)/g, (_match, char: string) => ESCAPES[char] ?? char);
        }

        rest = rest.slice(end + 1);
    }

    let nick = "";

    if (rest.startsWith(":")) {
        const end = rest.indexOf(" ");
        nick = rest.slice(1, end).split("!")[0] ?? "";
        rest = rest.slice(end + 1);
    }

    const colon = rest.indexOf(" :");
    const trailing = colon < 0 ? null : rest.slice(colon + 2);
    const [command = "", ...params] = (colon < 0 ? rest : rest.slice(0, colon)).split(" ");
    return { tags, nick, command, params, trailing };
}

/** `25:0-4,6-10/1902:12-16`: the places of Twitch emotes, counted in code points of what the person wrote. */
export function ircEmotes(tag: string, written: string): ChatEmote[] {
    if (!tag) {
        return [];
    }

    const letters = [...written];
    return tag
        .split("/")
        .flatMap((group) => {
            const [id, places = ""] = group.split(":");
            return places.split(",").flatMap((place) => {
                const [from, to] = place.split("-").map(Number);
                const name = letters.slice(from, to + 1).join("");
                return id && name ? [{ id, name, from }] : [];
            });
        })
        .sort((a, b) => a.from - b.from)
        .map(({ id, name }) => ({ id, name }));
}

/**
 * One chat message of a PRIVMSG or a sub notice, dated against `originMs` (the second 0 of the recording). Null for a
 * line that names no message: a time-out, a ban. A notice starts with Twitch's sentence, as the replay has it.
 */
export function twitchTagMessage({
    tags,
    text,
    sentAtMs,
    originMs,
}: {
    tags: Record<string, string>;
    /** What the person wrote; for a notice the sentence may already stand in front. */
    text: string;
    sentAtMs: number;
    originMs: number;
}): ChatMessage | null {
    if (!tags.id) {
        return null;
    }

    const system = tags["system-msg"] ?? "";
    const written = system && text.startsWith(system) ? text.slice(system.length).trimStart() : text;
    const shown = system ? [system, written].filter(Boolean).join(" ") : text;
    /** `/me` arrives wrapped in a control character, which the replay drops. */
    const isAction = shown.startsWith(ACTION) && shown.endsWith(CONTROL);
    const userId = tags["user-id"];
    return {
        id: tags.id,
        offsetSec: Math.round((sentAtMs - originMs) / 1000),
        sentAt: new Date(sentAtMs).toISOString(),
        type: "message",
        user: userId ? { id: userId, name: tags["display-name"] || tags.login || userId } : null,
        text: (isAction ? shown.slice(ACTION.length, -1) : shown).trim(),
        emotes: ircEmotes(tags.emotes ?? "", written),
    };
}
