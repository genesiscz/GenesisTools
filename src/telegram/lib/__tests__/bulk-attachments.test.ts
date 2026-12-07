import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bigInt from "big-integer";
import { Api } from "telegram";
import { AttachmentDownloader } from "../AttachmentDownloader";
import {
    ATTACHMENT_KINDS,
    fetchAttachmentPages,
    fetchAttachments,
    parseAttachmentKinds,
    selectAttachments,
} from "../bulk-attachments";
import { writeFully, writeStaged } from "../staged-file";
import { TelegramHistoryStore } from "../TelegramHistoryStore";
import { TGClient } from "../TGClient";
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
    function inventedMessage(id: number): Api.Message {
        return new Api.Message({
            id,
            peerId: new Api.PeerUser({ userId: bigInt(CHAT_ID) }),
            date: 1_750_000_000,
            message: "",
        });
    }

    function fakeDownloader(
        options: { missing?: number[]; failOnce?: Map<number, string>; failAlways?: number[] } = {}
    ) {
        const lookups: number[][] = [];
        const downloads: number[] = [];
        const failOnce = new Map(options.failOnce);
        const downloader = {
            fetchMessages: async (_peer: unknown, ids: number[]) => {
                lookups.push(ids);
                return new Map(
                    ids.filter((id) => !options.missing?.includes(id)).map((id) => [id, inventedMessage(id)] as const)
                );
            },
            download: async (
                _chatId: string,
                messageId: number,
                _index: number,
                download?: { message?: Api.Message }
            ) => {
                downloads.push(messageId);
                const once = failOnce.get(messageId);

                if (once) {
                    failOnce.delete(messageId);
                    throw new Error(once);
                }

                if (options.failAlways?.includes(messageId) || download?.message?.id !== messageId) {
                    throw new Error("invented network failure");
                }

                return { path: `/invented/${messageId}.jpg`, size: 100 * messageId, sha256: "" };
            },
        };

        return { downloader, lookups, downloads };
    }

    it("fetches page by page through the store's keyset pages, with the kinds filtered in SQL", async () => {
        const store = new TelegramHistoryStore();
        store.open(":memory:");
        for (const [id, kind] of [
            [1, "photo"],
            [2, "video"],
            [3, "photo"],
            [4, "photo"],
            [5, "photo"],
        ] as const) {
            store.upsertAttachment(attachment(id, kind, 100));
        }
        const { downloader, downloads } = fakeDownloader();
        const pages: number[][] = [];

        const summary = await fetchAttachmentPages({
            downloader,
            filter: {},
            peer: CHAT_ID,
            readPage: (after) => {
                const page = store.listAttachments(CHAT_ID, {
                    kinds: ["photo"],
                    after: after && { messageId: after.message_id, attachmentIndex: after.attachment_index },
                    limit: 2,
                });
                pages.push(page.map((each) => each.message_id));
                return page;
            },
        });

        expect(pages).toEqual([[1, 3], [4, 5], []]);
        expect(downloads).toEqual([1, 3, 4, 5]);
        expect(summary).toEqual({ fetched: 4, skipped: 0, failed: 0, bytes: 1300, indexed: 4 });
        store.close();
    });

    it("goes on past a failed file and sums the bytes of the fetched ones", async () => {
        const { downloader, lookups, downloads } = fakeDownloader({ failAlways: [2] });
        const failed: number[] = [];

        const summary = await fetchAttachments({
            downloader,
            selection: { fetch: [row(1), row(2), row(3)], skipped: [row(4)] },
            peer: CHAT_ID,
            onFailed: (failedRow) => failed.push(failedRow.message_id),
        });

        expect(summary).toEqual({ fetched: 2, skipped: 1, failed: 1, bytes: 400 });
        expect(lookups).toEqual([[1, 2, 3]]);
        expect(downloads).toEqual([1, 2, 3]);
        expect(failed).toEqual([2]);
    });

    it("looks up messages in batches of 100 and fails a row whose message is missing without a download", async () => {
        const { downloader, lookups, downloads } = fakeDownloader({ missing: [150] });
        const rows = Array.from({ length: 205 }, (_, index) => row(index + 1));

        const summary = await fetchAttachments({ downloader, selection: { fetch: rows, skipped: [] }, peer: CHAT_ID });

        expect(lookups.map((ids) => ids.length)).toEqual([100, 100, 5]);
        expect(downloads.length).toBe(204);
        expect(downloads.includes(150)).toBe(false);
        expect([summary.fetched, summary.failed]).toEqual([204, 1]);
    });

    it("waits out a flood wait and retries the same file", async () => {
        const { downloader, downloads } = fakeDownloader({ failOnce: new Map([[1, "FLOOD_WAIT_7"]]) });
        const sleeps: number[] = [];

        const summary = await fetchAttachments({
            downloader,
            selection: { fetch: [row(1), row(2)], skipped: [] },
            peer: CHAT_ID,
            sleep: async (ms) => {
                sleeps.push(ms);
            },
        });

        expect(sleeps).toEqual([7000]);
        expect([...downloads].sort()).toEqual([1, 1, 2]);
        expect(summary).toEqual({ fetched: 2, skipped: 0, failed: 0, bytes: 300 });
    });
});

describe("AttachmentDownloader.download", () => {
    let store: TelegramHistoryStore;
    let dir: string;

    beforeEach(() => {
        store = new TelegramHistoryStore();
        store.open(":memory:");
        dir = mkdtempSync(join(tmpdir(), "telegram-attachment-test-"));
        store.upsertAttachment({ ...attachment(10, "document", 6), mime_type: "application/pdf" });
    });

    afterEach(async () => {
        store.close();
        await rm(dir, { recursive: true, force: true });
    });

    /** A client whose downloadMedia writes the chunks through the given writer, and throws after them when asked. */
    function chunkClient(chunks: string[], failAfter = false): TGClient {
        const client = new TGClient(1, "0".repeat(32));
        Object.assign(client.raw, {
            downloadMedia: async (
                _media: unknown,
                params: { outputFile: { write: (chunk: Buffer) => Promise<void> } }
            ) => {
                for (const chunk of chunks) {
                    await params.outputFile.write(Buffer.from(chunk));
                }

                if (failAfter) {
                    throw new Error("invented connection reset");
                }

                return undefined;
            },
        });
        return client;
    }

    const message = new Api.Message({
        id: 10,
        peerId: new Api.PeerUser({ userId: bigInt(CHAT_ID) }),
        date: 1_750_000_000,
        message: "",
        media: new Api.MessageMediaEmpty(),
    });

    it("streams the chunks into a file named with the chat id inside --output-dir, with the hash of all chunks", async () => {
        const downloader = new AttachmentDownloader(chunkClient(["abc", "def"]), store);

        const result = await downloader.download(CHAT_ID, 10, 0, { outputDir: dir, message });

        expect(result.path).toBe(join(dir, `${CHAT_ID}-10-0.pdf`));
        expect([result.size, readFileSync(result.path, "utf8")]).toEqual([6, "abcdef"]);
        expect(result.sha256).toBe(createHash("sha256").update("abcdef").digest("hex"));
        expect(readdirSync(dir)).toEqual([`${CHAT_ID}-10-0.pdf`]);
    });

    it("leaves no file behind when the download fails partway", async () => {
        const downloader = new AttachmentDownloader(chunkClient(["abc"], true), store);

        await expect(downloader.download(CHAT_ID, 10, 0, { outputDir: dir, message })).rejects.toThrow(
            "invented connection reset"
        );
        expect(readdirSync(dir)).toEqual([]);
        expect(existsSync(join(dir, `${CHAT_ID}-10-0.pdf`))).toBe(false);
    });
});

describe("writeStaged", () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "tg-staged-"));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("gives two writers of one file their own staging files", async () => {
        const target = join(dir, "same.txt");
        const parts: string[] = [];

        await Promise.all(
            ["first", "second"].map((text) =>
                writeStaged(target, async (file) => {
                    parts.push(file.partPath);
                    await file.write(text);
                })
            )
        );

        expect(new Set(parts).size).toBe(2);
        expect(["first", "second"]).toContain(readFileSync(target, "utf8"));
        expect(readdirSync(dir)).toEqual(["same.txt"]);
    });

    it("removes the staging file when the rename fails and keeps the existing destination", async () => {
        const target = join(dir, "taken");
        mkdirSync(join(target, "inside"), { recursive: true });

        await expect(writeStaged(target, (file) => file.write("data"))).rejects.toThrow();
        expect(readdirSync(dir)).toEqual(["taken"]);
        expect(readdirSync(target)).toEqual(["inside"]);
    });

    it("stages a file with a 250-byte name under a short name in the same folder", async () => {
        const target = join(dir, `${"a".repeat(246)}.txt`);
        let partPath = "";

        await writeStaged(target, async (file) => {
            partPath = file.partPath;
            await file.write("data");
        });

        expect(partPath.length - dir.length).toBeLessThan(50);
        expect(readFileSync(target, "utf8")).toBe("data");
    });

    it("drops the staging file when keep says no", async () => {
        const target = join(dir, "empty.txt");

        await writeStaged(
            target,
            async () => 0,
            (count) => count > 0
        );
        expect(readdirSync(dir)).toEqual([]);
    });
});

describe("writeFully", () => {
    it("writes the rest of a chunk after a short write", async () => {
        const written: number[] = [];
        const handle = {
            write: async (buffer: Uint8Array, offset: number, length: number) => {
                const bytesWritten = Math.min(2, length);
                written.push(...buffer.subarray(offset, offset + bytesWritten));
                return { bytesWritten };
            },
        };

        await writeFully(handle, Uint8Array.from([1, 2, 3, 4, 5]));
        expect(written).toEqual([1, 2, 3, 4, 5]);
    });

    it("throws when a write takes no bytes", async () => {
        const handle = { write: async () => ({ bytesWritten: 0 }) };

        await expect(writeFully(handle, Uint8Array.from([1]))).rejects.toThrow("after 0 of 1 bytes");
    });
});
