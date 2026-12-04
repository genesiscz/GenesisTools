import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import type { TelegramHistoryStore } from "./TelegramHistoryStore";
import type { TGClient } from "./TGClient";

const ATTACHMENTS_BASE = toolDataDir("telegram", "chats");

export interface DownloadOptions {
    /** The file to write; wins over outputDir. */
    outputPath?: string;
    /** The folder for <messageId>-<index><ext>; default: chats/<chatId>/attachments. */
    outputDir?: string;
    /** The chat's peer for GramJS; default: the chat id. A chat outside the watched list needs its dialog entity. */
    peer?: EntityLike;
    /** The message, when the caller looked it up already (fetchMessages); then download skips its own lookup. */
    message?: Api.Message;
}

export class AttachmentDownloader {
    constructor(
        private client: TGClient,
        private store: TelegramHistoryStore
    ) {}

    /** The messages with these ids, keyed by id, in one Telegram lookup. A missing id is not in the map. */
    async fetchMessages(peer: EntityLike, ids: number[]): Promise<Map<number, Api.Message>> {
        const messages = await this.client.getMessagesByIds(peer, ids);
        return new Map(messages.map((message) => [message.id, message]));
    }

    async download(
        chatId: string,
        messageId: number,
        attachmentIndex: number,
        options: DownloadOptions = {}
    ): Promise<{ path: string; size: number; sha256: string }> {
        const attachments = this.store.getAttachments(chatId, messageId);
        const attachment = attachments.find((a) => a.attachment_index === attachmentIndex);

        if (!attachment) {
            throw new Error(`Attachment not found: chat=${chatId} msg=${messageId} idx=${attachmentIndex}`);
        }

        if (attachment.is_downloaded && attachment.local_path && existsSync(attachment.local_path)) {
            return {
                path: attachment.local_path,
                size: attachment.file_size ?? 0,
                sha256: attachment.sha256 ?? "",
            };
        }

        let targetMessage: Api.Message | null = options.message ?? null;

        if (!targetMessage) {
            for await (const msg of this.client.getMessages(options.peer ?? chatId, {
                minId: messageId - 1,
                maxId: messageId + 1,
                limit: 3,
            })) {
                if (msg.id === messageId) {
                    targetMessage = msg;
                    break;
                }
            }
        }

        if (!targetMessage?.media) {
            throw new Error(`Message ${messageId} not found or has no media`);
        }

        const dir = options.outputPath
            ? resolve(dirname(options.outputPath))
            : resolve(options.outputDir ?? resolve(ATTACHMENTS_BASE, chatId, "attachments"));

        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }

        const ext = this.guessExtension(attachment.mime_type, attachment.file_name);
        const fileName = options.outputPath
            ? resolve(options.outputPath)
            : resolve(dir, `${messageId}-${attachmentIndex}${ext}`);

        const buffer = (await this.client.raw.downloadMedia(targetMessage.media, {})) as Buffer;

        if (!buffer) {
            throw new Error("Download returned empty buffer");
        }

        await Bun.write(fileName, buffer);

        const hash = createHash("sha256").update(buffer).digest("hex");

        this.store.markAttachmentDownloaded(chatId, messageId, attachmentIndex, fileName, hash);

        return { path: fileName, size: buffer.length, sha256: hash };
    }

    private guessExtension(mimeType: string | null, fileName: string | null): string {
        if (fileName) {
            const dot = fileName.lastIndexOf(".");

            if (dot !== -1) {
                return fileName.slice(dot);
            }
        }

        const mimeMap: Record<string, string> = {
            "image/jpeg": ".jpg",
            "image/png": ".png",
            "image/webp": ".webp",
            "image/gif": ".gif",
            "video/mp4": ".mp4",
            "audio/ogg": ".ogg",
            "audio/mpeg": ".mp3",
            "application/pdf": ".pdf",
        };

        return mimeMap[mimeType ?? ""] ?? "";
    }
}
