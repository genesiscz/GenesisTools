import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { ReactionKind, WordMatcher } from "./words";

/** Chat reacts after the moment: a message is dated this much earlier. */
export const CHAT_DELAY_SEC = 6;

const lineSchema = z.object({
    offsetSec: z.number(),
    type: z.string().optional(),
    user: z.object({ id: z.string().optional(), name: z.string() }).nullable().optional(),
    text: z.string(),
    emotes: z.array(z.object({ name: z.string() })).default([]),
});

export interface ChatEvent {
    /** Seconds into the recording, already moved back by {@link CHAT_DELAY_SEC}. */
    atSec: number;
    who: string;
    text: string;
    /** The text as it can stand on screen, when it differs: without the site's emotes, which are pictures in chat. */
    shown?: string;
    kinds: ReactionKind[];
}

/** "!clip", "#clip": no other command says anything about the moment, and this one is a wish. */
const CLIP_COMMAND = /^[!#$]\s*[ck]lip\b/i;

/** An emote's name ("emojiDead", "collectibleswideKEKW") means nothing as letters in the picture of a clip. */
function withoutEmotes(text: string, emotes: ReadonlyArray<{ name: string }>): string {
    const names = new Set(emotes.map((emote) => emote.name));
    return text
        .split(/\s+/)
        .filter((word) => !names.has(word))
        .join(" ")
        .trim();
}

const isMessage = ({ user, type }: Pick<z.infer<typeof lineSchema>, "user" | "type">) =>
    Boolean(user) && (!type || type === "message" || type === "reply");

/** How many messages stand in the saved chat: also commands and bots, which say nothing about a moment. */
export function countMessages(path: string): number {
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    return lines.filter((line) => {
        const parsed = lineSchema.safeParse(SafeJSON.parse(line, { strict: true }));
        return parsed.success && isMessage(parsed.data);
    }).length;
}

/** One saved chat file as events. Commands, bots and lines that are not messages of a viewer are left out. */
export function readChatEvents(path: string, matcher: WordMatcher): ChatEvent[] {
    if (!existsSync(path)) {
        return [];
    }

    const events: ChatEvent[] = [];

    for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line) {
            continue;
        }

        const parsed = lineSchema.safeParse(SafeJSON.parse(line, { strict: true }));

        if (!parsed.success) {
            continue;
        }

        const { offsetSec, user, text, emotes, type } = parsed.data;

        const isWish = CLIP_COMMAND.test(text);

        if (!user || (text.startsWith("!") && !isWish) || (type && type !== "message" && type !== "reply")) {
            continue;
        }

        if (matcher.isBot(user.name)) {
            continue;
        }

        events.push({
            atSec: Math.max(0, offsetSec - CHAT_DELAY_SEC),
            who: user.id ?? user.name,
            text,
            ...(isWish ? { shown: "" } : emotes.length > 0 ? { shown: withoutEmotes(text, emotes) } : {}),
            kinds: [
                ...new Set([
                    ...matcher.kindsOf(
                        text,
                        emotes.map((emote) => emote.name)
                    ),
                    ...(isWish ? (["clip"] as const) : []),
                ]),
            ],
        });
    }

    return events.sort((a, b) => a.atSec - b.atSec);
}
