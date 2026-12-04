import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ATTACHMENT_KINDS, fetchAttachments, parseAttachmentKinds, selectAttachments } from "../bulk-attachments";
import { TelegramHistoryStore } from "../TelegramHistoryStore";
import type { AttachmentRow, UpsertAttachmentInput } from "../types";

const CHAT_ID = "5151";
const MB = 1024 * 1024;

function attachment(messageId: number, kind: string, fileSize: number | null): UpsertAttachmentInput {
    return {
        chat_id: CHAT_ID,
        message_id: messageId,
        attachment_index: 0,
        kind,
        mime_type: null,
        file_name: null,
        file_size: fileSize,
        telegram_file_id: null,
    };
}

function row(messageId: number): AttachmentRow {
    return { ...attachment(messageId, "photo", 100), is_downloaded: 0, local_path: null, sha256: null };
}

describe("selectAttachments", () => {
    let store: TelegramHistoryStore;

    beforeEach(() => {
        store = new TelegramHistoryStore();
        store.open(":memory:");
    });

    afterEach(() => {
        store.close();
    });

    it("keeps the kinds, skips larger files and downloaded files that still exist, and fetches unknown sizes", () => {
        store.upsertAttachment(attachment(1, "photo", 200_000));
        store.upsertAttachment(attachment(2, "video", 2 * MB));
        store.upsertAttachment(attachment(3, "document", null));
        store.upsertAttachment(attachment(4, "voice", 30_000));
        store.upsertAttachment(attachment(5, "voice", 30_000));
        store.upsertAttachment(attachment(6, "sticker", 10_000));
        store.markAttachmentDownloaded(CHAT_ID, 4, 0, "/invented/4.ogg", "invented-sha");
        store.markAttachmentDownloaded(CHAT_ID, 5, 0, "/invented/gone.ogg", "invented-sha");

        const selection = selectAttachments(
            store.listAttachments(CHAT_ID),
            { kinds: parseAttachmentKinds("photo, video,document,VOICE"), maxSizeBytes: MB },
            (path) => path === "/invented/4.ogg"
        );

        expect(selection.fetch.map((selected) => selected.message_id)).toEqual([1, 3, 5]);
        expect(selection.skipped.map((skipped) => skipped.message_id)).toEqual([2, 4]);
    });

    it("names the valid kinds for an unknown word", () => {
        expect(() => parseAttachmentKinds("photo,gif")).toThrow(
            `Unknown attachment kind "gif". Valid: ${ATTACHMENT_KINDS.join(", ")}`
        );
    });
});

describe("fetchAttachments", () => {
    it("goes on past a failed file and sums the bytes of the fetched ones", async () => {
        const calls: number[] = [];
        const failed: number[] = [];
        const downloader = {
            download: async (_chatId: string, messageId: number) => {
                calls.push(messageId);

                if (messageId === 2) {
                    throw new Error("invented network failure");
                }

                return { path: `/invented/${messageId}.jpg`, size: 100 * messageId, sha256: "" };
            },
        };

        const summary = await fetchAttachments({
            downloader,
            selection: { fetch: [row(1), row(2), row(3)], skipped: [row(4)] },
            peer: CHAT_ID,
            onFailed: (failedRow) => failed.push(failedRow.message_id),
        });

        expect(summary).toEqual({ fetched: 2, skipped: 1, failed: 1, bytes: 400 });
        expect(calls).toEqual([1, 2, 3]);
        expect(failed).toEqual([2]);
    });
});
