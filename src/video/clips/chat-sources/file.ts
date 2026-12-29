import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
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

/** How much of a file is looked at to tell whether it is a chat. */
const SAMPLE_BYTES = 64 * 1024;

/** The JSON value of a text, or null when it is not one whole value. */
function parseDocument(text: string): unknown {
    try {
        return SafeJSON.parse(text, { strict: true });
    } catch (error) {
        logger.debug({ error }, "[video] not one JSON document");
        return null;
    }
}

function sampleOf(path: string): string {
    const fd = openSync(path, "r");

    try {
        const buffer = Buffer.alloc(SAMPLE_BYTES);
        return buffer.toString("utf8", 0, readSync(fd, buffer, 0, SAMPLE_BYTES, 0));
    } finally {
        closeSync(fd);
    }
}

/**
 * Whether the start of a file can be a chat. A first line that is no whole JSON value is the start of a long or
 * pretty-printed document, which only the full read can judge.
 */
function mayBeChat(sample: string): boolean {
    const text = sample.trimStart();

    if (!text) {
        return true;
    }

    if (!text.startsWith("{")) {
        return false;
    }

    const first = parseDocument(text.split("\n", 1)[0]);
    return first === null || savedSchema.safeParse(first).success || (typeof first === "object" && "comments" in first);
}

export function readChatFile(content: string): ChatMessage[] {
    // A saved chat of several lines is not one document, so it falls through to the lines.
    if (content.trimStart().startsWith("{")) {
        const parsed = downloaderSchema.safeParse(parseDocument(content));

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

    const { span } = recording;
    return readChatFile(readFileSync(path, "utf8"))
        .filter(({ offsetSec }) => !span || (offsetSec >= span.fromSec && offsetSec <= span.toSec))
        .sort((a, b) => a.offsetSec - b.offsetSec);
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

        return mayBeChat(sampleOf(recording.file))
            ? { ok: true, why: "The named file reads as a chat" }
            : { ok: false, why: "The named file is no saved chat and no TwitchDownloader JSON file" };
    },
    async read({ recording, fromSec, toSec }) {
        const messages = await load(recording);
        return messages.filter((message) => message.offsetSec >= fromSec && message.offsetSec < toSec);
    },
};
