import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { FileIdentityCache, fileIdentity } from "./identity-cache";

const dir = mkdtempSync(join(tmpdir(), "identity-cache-"));

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

function isText(value: unknown): value is string {
    return typeof value === "string";
}

function cacheAt(path: string, version = 1): FileIdentityCache<string> {
    return new FileIdentityCache<string>({ limit: 10, persist: { path: () => path, version, isValue: isText } });
}

describe("FileIdentityCache", () => {
    it("serves a value only while the file keeps the identity it was computed for", async () => {
        const file = join(dir, "grows.jsonl");
        writeFileSync(file, "one\n");
        const cache = new FileIdentityCache<string>({ limit: 10 });
        const before = fileIdentity(file);

        expect(before).not.toBeNull();
        cache.set(file, before ?? { ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0 }, "parsed one");

        expect(cache.get(file, fileIdentity(file))).toBe("parsed one");

        appendFileSync(file, "two\n");

        expect(cache.get(file, fileIdentity(file))).toBeUndefined();
        expect(cache.get(join(dir, "never-written"), fileIdentity(join(dir, "never-written")))).toBeUndefined();
    });

    it("answers null for a file that is not there, without a line in the log", () => {
        const debug = spyOn(logger, "debug");

        try {
            expect(fileIdentity(join(dir, "never-written"))).toBeNull();
            expect(debug).not.toHaveBeenCalled();
            // A name below a file is a real surprise, and that one is logged.
            writeFileSync(join(dir, "a-file"), "text");
            expect(fileIdentity(join(dir, "a-file", "below", "\0"))).toBeNull();
            expect(debug).toHaveBeenCalledTimes(1);
        } finally {
            debug.mockRestore();
        }
    });

    it("evicts the least recently used entry, so an entry read again stays", () => {
        const cache = new FileIdentityCache<string>({ limit: 2 });
        const identity = { ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 };
        cache.set("a", identity, "A");
        cache.set("b", identity, "B");
        cache.get("a", identity);
        cache.set("c", identity, "C");

        expect([cache.get("a", identity), cache.get("b", identity), cache.get("c", identity)]).toEqual([
            "A",
            undefined,
            "C",
        ]);
    });

    it("drops the oldest entry past its limit", () => {
        const cache = new FileIdentityCache<string>({ limit: 2 });
        const identity = { ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 };
        cache.set("a", identity, "A");
        cache.set("b", identity, "B");
        cache.set("c", identity, "C");

        expect([cache.get("a", identity), cache.get("b", identity), cache.get("c", identity)]).toEqual([
            undefined,
            "B",
            "C",
        ]);
    });

    it("hands its entries to a new process through the saved file, and ignores another version", async () => {
        const saved = join(dir, "cache", "saved.json");
        const identity = { ino: 7, size: 3, mtimeMs: 10, ctimeMs: 11 };
        const writer = cacheAt(saved);
        await writer.load();
        writer.set("/x.jsonl", identity, "header of x");
        await writer.save();

        const reader = cacheAt(saved);
        await reader.load();
        expect(reader.get("/x.jsonl", identity)).toBe("header of x");
        expect(reader.get("/x.jsonl", { ...identity, ctimeMs: 12 })).toBeUndefined();

        const newer = cacheAt(saved, 2);
        await newer.load();
        expect(newer.get("/x.jsonl", identity)).toBeUndefined();
    });

    it("drops a saved entry whose value fails the check", async () => {
        const saved = join(dir, "bad.json");
        const identity = { ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 };
        writeFileSync(
            saved,
            SafeJSON.stringify({ version: 1, entries: { "/y": { identity, value: 42 } } }, { strict: true })
        );
        const cache = cacheAt(saved);
        await cache.load();

        expect(cache.get("/y", identity)).toBeUndefined();
    });

    it("loading a file saved under a larger limit keeps only the newest entries up to this limit", async () => {
        const path = join(dir, "shrunk.json");
        const big = new FileIdentityCache<string>({
            limit: 10,
            persist: { path: () => path, version: 1, isValue: isText },
        });
        const id = (n: number) => ({ ino: n, size: n, mtimeMs: n, ctimeMs: n });

        for (const n of [1, 2, 3, 4, 5]) {
            big.set(`/f${n}`, id(n), `v${n}`);
        }

        await big.save();
        const small = new FileIdentityCache<string>({
            limit: 3,
            persist: { path: () => path, version: 1, isValue: isText },
        });
        await small.load();

        expect([1, 2, 3, 4, 5].map((n) => small.get(`/f${n}`, id(n)) ?? null)).toEqual([null, null, "v3", "v4", "v5"]);
    });

    it("saves started together write one after the other, and the file ends with the newest entries", async () => {
        const path = join(dir, "together.json");
        const cache = cacheAt(path);
        const id = (n: number) => ({ ino: n, size: n, mtimeMs: n, ctimeMs: n });

        cache.set("/a", id(1), "first");
        const first = cache.save();
        cache.set("/b", id(2), "second");
        const second = cache.save();
        await Promise.all([first, second]);

        const saved: unknown = SafeJSON.parse(await Bun.file(path).text(), { strict: true });
        const keys =
            typeof saved === "object" && saved !== null && "entries" in saved && typeof saved.entries === "object"
                ? Object.keys(saved.entries ?? {}).sort()
                : [];
        expect(keys).toEqual(["/a", "/b"]);
        expect(await Bun.file(`${path}.${process.pid}.tmp`).exists()).toBe(false);
    });
});
