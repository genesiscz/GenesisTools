import type { ExportedMessage } from "../types";

export type NameOf = (mri: string | null | undefined) => string | null;

/** A raw Teams id (a person or a thread) that must never be printed as a name. */
export function isRawTeamsId(value: string): boolean {
    return /^\d+:/.test(value);
}

/**
 * One readable sentence for a system event. Teams stores these as XML or JSON payloads of ids and timestamps;
 * printed as they are, they filled the export with unreadable lines.
 */
export function describeSystemEvent(
    message: Pick<ExportedMessage, "messageType" | "html" | "text">,
    nameOf: NameOf
): string {
    const raw = message.html ?? "";
    const tag = (name: string) => raw.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i"))?.[1]?.trim() ?? null;
    const who = nameOf(tag("initiator")) ?? "Someone";

    switch (message.messageType) {
        case "ThreadActivity/AddMember":
            return `${who} added ${people(targets(raw), nameOf)}`;
        case "ThreadActivity/DeleteMember":
            return `${who} removed ${people(targets(raw), nameOf)}`;
        case "ThreadActivity/TopicUpdate":
            return `${who} named the chat "${decodeEntities(tag("value") ?? "")}"`;
        case "ThreadActivity/PictureUpdate":
            return `${who} changed the chat picture`;
        case "ThreadActivity/PinnedItemsUpdate":
            return pinned(raw, nameOf);
        case "Event/Call":
            return call(raw, nameOf);
        default:
            return message.messageType.replace(/^ThreadActivity\//, "").replace(/([a-z])([A-Z])/g, "$1 $2");
    }
}

/** Names that only a system event knows: the participants of a call carry their display name. */
export function namesInSystemEvent(html: string | null): Array<[string, string]> {
    const found: Array<[string, string]> = [];

    for (const part of (html ?? "").matchAll(/<part identity="([^"]+)">[\s\S]*?<\/part>/gi)) {
        const displayName = part[0].match(/<displayName>([\s\S]*?)<\/displayName>/i)?.[1]?.trim();

        if (displayName && !isRawTeamsId(displayName)) {
            found.push([part[1], decodeEntities(displayName)]);
        }
    }

    return found;
}

function targets(raw: string): string[] {
    return [...new Set([...raw.matchAll(/<target>([\s\S]*?)<\/target>/gi)].map((match) => match[1].trim()))];
}

function people(mris: string[], nameOf: NameOf): string {
    const known = mris.map((mri) => nameOf(mri)).filter((name): name is string => name !== null);
    const unknown = mris.length - known.length;

    if (known.length === 0) {
        return unknown === 1 ? "1 member" : `${unknown} members`;
    }

    return unknown > 0 ? `${known.join(", ")} and ${unknown} more` : known.join(", ");
}

function pinned(raw: string, nameOf: NameOf): string {
    const userId = raw.match(/"userId"\s*:\s*"([^"]+)"/)?.[1];
    const operation = raw.match(/"operation"\s*:\s*"([^"]+)"/)?.[1] ?? "pinned";

    return `${nameOf(userId) ?? "Someone"} ${operation} a message`;
}

function call(raw: string, nameOf: NameOf): string {
    const parts = [...raw.matchAll(/<part identity="([^"]+)">([\s\S]*?)<\/part>/gi)];
    const names = parts.map((part) => nameOf(part[1])).filter((name): name is string => name !== null);

    if (/<ended\s*\/>/i.test(raw)) {
        const seconds = Math.max(
            0,
            ...parts.map((part) => Number(part[2].match(/<duration>(\d+)<\/duration>/i)?.[1] ?? 0))
        );
        const length = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;

        return names.length > 0 ? `Call ended after ${length}: ${names.join(", ")}` : `Call ended after ${length}`;
    }

    return names.length > 0 ? `${names[0]} started a call` : "Call started";
}

function decodeEntities(value: string): string {
    return value
        .replace(/&quot;/gi, '"')
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&amp;/gi, "&");
}
