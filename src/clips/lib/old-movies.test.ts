import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { changeAuto } from "./auto";
import { type Clip, readClip, saveClip } from "./clip";
import { newCompilation } from "./compilation/store";
import type { siteStillHas } from "./movie-back";
import { oldMovies, removeOldMovies } from "./old-movies";
import { clipDir } from "./paths";
import { savePost } from "./publishers/post-record";
import { noteRecording } from "./recording";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-06-30T12:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();
const RECORDING = "https://www.twitch.tv/videos/1000001";
/** A site that keeps its recordings. */
const KEPT = "https://www.youtube.com/watch?v=abcdefghijk";
const root = mkdtempSync(join(tmpdir(), "clips-old-"));

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(root, "home-")));
});

/** A dropped clip of a recording with its movie in its folder; `over` changes what a test is about. */
function clipAt(id: string, { dropped = 30, url = KEPT, site = "youtube", movie }: ClipOptions = {}): Clip {
    const path = movie ?? join(clipDir(id), "movie.mp4");
    mkdirSync(clipDir(id), { recursive: true });
    writeFileSync(path, "not a real movie");
    return saveClip({
        version: 1,
        id,
        title: "Night",
        streamer: "alice",
        language: null,
        movie: path,
        durationSec: 3,
        candidateId: null,
        createdAt: ago(60),
        origin: { kind: "pieces" },
        decision:
            dropped === null
                ? null
                : { is: "dropped", by: { kind: "person", name: null, session: null }, at: ago(dropped) },
        source: { site, url, fromSec: 0, toSec: 3, chat: null },
    });
}

interface ClipOptions {
    dropped?: number | null;
    url?: string | null;
    site?: Clip["source"]["site"];
    movie?: string;
}

const post = (clipId: string, state: "published" | "planned", days: number) =>
    savePost({
        version: 1,
        clipId,
        channelId: "alice-tiktok",
        platform: "tiktok",
        publisher: "manual",
        state,
        message: null,
        url: null,
        afterwards: [],
        movie: join(clipDir(clipId), "export.mp4"),
        caption: "Night",
        fingerprint: "f",
        remote: null,
        startedAt: ago(days),
        updatedAt: ago(days),
        out: state === "published" ? { at: ago(days), by: "word" } : null,
    });

const listed = () => oldMovies({ dropDays: 7, outDays: 14 }, NOW).map(({ clipId }) => clipId);

describe("the movies that the clean-up may remove", () => {
    test("a dropped clip after its days, and a clip that is out after its own", () => {
        clipAt("dropped-long");
        clipAt("dropped-today", { dropped: 1 });
        clipAt("undecided", { dropped: null });
        clipAt("out-long", { dropped: null });
        post("out-long", "published", 15);
        clipAt("out-lately", { dropped: null });
        post("out-lately", "published", 10);

        expect(listed().sort()).toEqual(["dropped-long", "out-long"]);
    });

    test("never one from a file of this Mac, nor one that a person keeps elsewhere", () => {
        clipAt("from-a-file", { site: "file", url: null });
        clipAt("kept-elsewhere", { movie: join(root, "elsewhere.mp4") });

        expect(listed()).toEqual([]);
    });

    test("never one that a full video plays or a planned post needs", () => {
        clipAt("in-a-video");
        newCompilation({ format: "16x9", clipIds: ["in-a-video"] });
        clipAt("to-go-out");
        post("to-go-out", "planned", 30);

        expect(listed()).toEqual([]);
    });

    test("never one whose recording the site removed, or removes before now", () => {
        clipAt("gone", { url: RECORDING });
        noteRecording({
            id: "twitch-1000001",
            site: "twitch",
            url: RECORDING,
            title: "Night",
            goesAt: { at: ago(-60), sure: true },
            goneAt: ago(2),
        });
        expect(listed()).toEqual([]);
    });

    test("one whose recording the site keeps for less than two more weeks stays here", () => {
        clipAt("soon-gone", { url: RECORDING });
        expect(listed()).toEqual([]);
        const note = (days: number) =>
            noteRecording({
                id: "twitch-1000001",
                site: "twitch",
                url: RECORDING,
                title: "Night",
                goesAt: { at: ago(-days), sure: true },
            });
        note(10);
        expect(listed()).toEqual([]);
        note(30);
        expect(listed()).toEqual(["soon-gone"]);
    });
});

describe("the clean-up", () => {
    const removed: string[] = [];
    const trash = (paths: readonly string[]) => void removed.push(...paths);

    const hasIt: typeof siteStillHas = async () => true;

    beforeEach(() => {
        removed.length = 0;
        clipAt("dropped-long");
    });

    test("does nothing until the person switches it on, and nothing while all work is stopped", async () => {
        expect(await removeOldMovies({ now: NOW, trash, ask: hasIt })).toEqual([]);
        await changeAuto(() => ({ cleanMovies: true, paused: true }));
        expect(await removeOldMovies({ now: NOW, trash, ask: hasIt })).toEqual([]);
        expect(removed).toEqual([]);
    });

    test("removes only the movie, and looks once a day", async () => {
        await changeAuto(() => ({ cleanMovies: true }));

        expect(await removeOldMovies({ now: NOW, trash, ask: hasIt })).toEqual(["dropped-long"]);
        expect(removed).toEqual([join(clipDir("dropped-long"), "movie.mp4")]);
        expect(await removeOldMovies({ now: new Date(NOW.getTime() + 60_000), trash, ask: hasIt })).toEqual([]);
    });

    test("keeps a movie when its site does not say that it still has the recording", async () => {
        await changeAuto(() => ({ cleanMovies: true }));

        expect(await removeOldMovies({ now: NOW, trash, ask: async () => false })).toEqual([]);
        expect(removed).toEqual([]);
    });

    test("removes nothing when he switches it off or keeps the clip while the site is asked", async () => {
        await changeAuto(() => ({ cleanMovies: true }));
        const switchedOff = async () => {
            await changeAuto(() => ({ cleanMovies: false }));
            return true;
        };

        expect(await removeOldMovies({ now: NOW, trash, ask: switchedOff })).toEqual([]);

        await changeAuto(() => ({ cleanMovies: true, cleanedAt: null }));
        const kept = async () => {
            saveClip({ ...readClip("dropped-long"), decision: null });
            return true;
        };

        expect(await removeOldMovies({ now: NOW, trash, ask: kept })).toEqual([]);
        expect(removed).toEqual([]);
    });
});
