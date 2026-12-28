import { readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { ChatMessage, ChatRecording, ChatSource } from "../types";
import { perRecording } from "./per-recording";

/** TwitchDownloader's chat JSON (`ChatRoot.cs`), the fields read from it. */
const downloaderSchema = z.object({
    comments: z.array(
        z.object({
            _id: z.string(),
            created_at: z.string(),
            content_offset_seconds: z.number(),
            commenter: z.object({ _id: z.string(), display_name: z.string() }).nullish(),
            message: z.object({
                body: z.string(),
                fragments: z
                    .array(z.object({ text: z.string(), emoticon: z.object({ emoticon_id: z.string() }).nullish() }))
                    .nullish(),
            }),
        })
    ),
});

/** One line of a chat this tool saved. */
const savedSchema = z.object({
    id: z.string(),
    offsetSec: z.number(),
    sentAt: z.string(),
    type: z.string(),
    user: z.object({ id: z.string(), name: z.string() }).nullable(),
    text: z.string(),
    emotes: z.array(z.object({ id: z.string(), name: z.string() })),
});

export function readChatFile(content: string): ChatMessage[] {
    const whole = content.trimStart();

    if (whole.startsWith("{") && whole.includes('"comments"')) {
        const parsed = downloaderSchema.safeParse(SafeJSON.parse(content, { strict: true }));

        if (parsed.success) {
            return parsed.data.comments.map((comment) => ({
                id: comment._id,
                offsetSec: comment.content_offset_seconds,
                sentAt: comment.created_at,
                type: "message",
                user: comment.commenter ? { id: comment.commenter._id, name: comment.commenter.display_name } : null,
                text: comment.message.body,
                emotes: (comment.message.fragments ?? []).flatMap(({ text, emoticon }) =>
                    emoticon ? [{ id: emoticon.emoticon_id, name: text }] : []
                ),
            }));
        }
    }

    return content.split("\n").flatMap((line, index) => {
        if (!line.trim()) {
            return [];
        }

        const parsed = savedSchema.safeParse(SafeJSON.parse(line, { strict: true }));

        if (!parsed.success) {
            throw new Error(`Line ${index + 1} is not a chat message of a saved chat or a TwitchDownloader JSON file`);
        }

        return [parsed.data];
    });
}

const load = perRecording(async (recording: ChatRecording) => {
    const path = recording.file;

    if (!path) {
        throw new Error("No chat file is named");
    }

    return readChatFile(readFileSync(path, "utf8")).sort((a, b) => a.offsetSec - b.offsetSec);
});

export const fileChatSource: ChatSource = {
    id: "file",
    title: "A chat file",
    kind: "file",
    version: 1,
    speed: 100,
    stretchSec: 3600,
    jobs: 4,
    async can(recording) {
        if (!recording.file) {
            return { ok: false, why: "No chat file is named" };
        }

        const messages = await load(recording);
        return { ok: true, why: `The file holds ${messages.length} messages` };
    },
    async read({ recording, fromSec, toSec }) {
        const messages = await load(recording);
        return messages.filter((message) => message.offsetSec >= fromSec && message.offsetSec < toSec);
    },
};
