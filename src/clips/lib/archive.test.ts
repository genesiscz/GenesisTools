import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type ArchiveEntry,
    countByMonth,
    dateOfKickClip,
    linkAt,
    loadEntries,
    saveEntry,
    search,
    sentencesOf,
    setTranscriptsDir,
    transcriptsDir,
} from "./archive";
import { refusalOf } from "./archive-fetch";
import { indexArchive, oppositeCandidates, sameRecording } from "./archive-opposite";
import { negationsOf, stemOf } from "./archive-words";
import { SaidBefore } from "./effects/said-before";
import type { Fact, FactsFile } from "./facts";
import { OWNERS_LOOK } from "./look";
import { valueReader } from "./params";

const entry = (id: string, date: string | null, ...sentences: string[]): ArchiveEntry => ({
    version: 1,
    id,
    streamer: "streamer-a",
    url: `https://www.youtube.com/watch?v=${id}`,
    title: `stream ${id}`,
    date,
    dateOf: date ? "upload" : null,
    language: "cs",
    segments: sentences.map((text, index) => ({ start: index * 10, end: index * 10 + 8, text })),
});

const FILLER = Array.from({ length: 40 }, (_, index) => `Dneska hrajeme level číslo ${index}.`);
const OLD = entry("aaaaaaaaaaa", "2026-03-02", ...FILLER, "Marvela já hrát nikdy nebudu.", "Tak jdeme dál.");

describe("archive words", () => {
    test("stems and negations work without accents", () => {
        expect(stemOf("streamovat")).toBe(stemOf("streamuju"));
        expect(stemOf("kola")).toBe(stemOf("kolo"));
        expect(negationsOf("Já to nechci, nikdy.")).toEqual(["nechci", "nikdy"]);
        expect(negationsOf("To je nejlepší, nebo ne?")).toEqual([]);
    });

    test("captions without full stops are cut at a pause, and keep their second", () => {
        const found = sentencesOf({
            ...OLD,
            segments: [
                { start: 1, end: 3, text: "tohle je první" },
                { start: 3, end: 4, text: "a pokračuje" },
                { start: 9, end: 10, text: "nová věta" },
            ],
        });

        expect(found.map((item) => [item.text, item.sec])).toEqual([
            ["tohle je první a pokračuje", 1],
            ["nová věta", 9],
        ]);
        expect(found[1].before).toBe("tohle je první a pokračuje");
    });

    test("a search shows the words as said, with the sentence around and a link at the second", () => {
        const [match, ...rest] = search([OLD], "marvel hrat");

        expect(rest).toEqual([]);
        expect(match.text).toBe("Marvela já hrát nikdy nebudu.");
        expect(match.before).toBe("Dneska hrajeme level číslo 39.");
        expect(match.after).toBe("Tak jdeme dál.");
        expect(match.link).toBe("https://www.youtube.com/watch?v=aaaaaaaaaaa&t=400s");
    });

    test("counts stand per month, and recordings without a date are apart", () => {
        const matches = search(
            [
                entry("bbbbbbbbbbb", "2026-04-01", "Kobliha kobliha."),
                entry("ccccccccccc", "2026-04-20", "Mám koblihu."),
                entry("ddddddddddd", null, "Kobliha."),
            ],
            "kobliha"
        );

        expect(countByMonth(matches)).toEqual([
            { month: "2026-04", times: 3, recordings: 2 },
            { month: null, times: 1, recordings: 1 },
        ]);
    });

    test("links and clip dates", () => {
        expect(linkAt("https://www.twitch.tv/videos/1", 3725)).toBe("https://www.twitch.tv/videos/1?t=1h2m5s");
        expect(linkAt("https://kick.com/streamer-a/clips/clip_1", 30)).toBe("https://kick.com/streamer-a/clips/clip_1");
        expect(dateOfKickClip("https://kick.com/streamer-a/clips/clip_01JB04V6B1MR4K32C5CCZQ4B5P")).toMatch(
            /^2024-10-2[45]$/
        );
        expect(refusalOf(new Error("Sign in to confirm you're not a bot"))).not.toBeNull();
        expect(refusalOf(new Error("Video unavailable"))).toBeNull();
    });
});

describe("said the opposite", () => {
    const archive = indexArchive([OLD]);

    test("an earlier sentence that denies the same rare words is proposed", () => {
        const [found] = oppositeCandidates({ text: "Marvela budu hrát celý den.", date: "2026-05-01" }, archive);

        expect(found.earlier.text).toBe("Marvela já hrát nikdy nebudu.");
        expect(found.words).toContain("Marvela");
        expect(found.reason).toContain("read both with their context");
    });

    test("a later recording, its own recording and a sentence that agrees are not proposed", () => {
        const now = "Marvela budu hrát celý den.";

        expect(oppositeCandidates({ text: now, date: "2026-01-01" }, archive)).toEqual([]);
        expect(oppositeCandidates({ text: now, url: OLD.url }, archive)).toEqual([]);
        expect(oppositeCandidates({ text: "Marvela nikdy nebudu hrát." }, archive)).toEqual([]);
        expect(oppositeCandidates({ text: "Budu dneska dělat level." }, archive)).toEqual([]);
    });

    test("the director gets one note without operations", () => {
        const facts: FactsFile = {
            version: 1,
            movie: "/tmp/streamer-a.mp4",
            durationSec: 30,
            sensors: [],
            facts: "Marvela budu hrát celý den.".split(" ").map(
                (text, index): Fact => ({
                    kind: "word",
                    fromSec: 2 + index * 0.3,
                    toSec: 2.3 + index * 0.3,
                    text,
                    estimated: false,
                })
            ),
        };
        const context = {
            clip: null,
            streamer: null,
            language: "cs",
            source: { width: 1920, height: 1080 },
            canvas: { width: 1080, height: 1920 },
            layout: [],
            kept: [{ fromSec: 0, toSec: 30 }],
            editorCaptions: false,
            values: valueReader(() => []),
            look: OWNERS_LOOK,
            viewers: new Set<string>(),
        };
        const [note, ...rest] = new SaidBefore(() => archive).propose(facts, context);

        expect(rest).toEqual([]);
        expect(note).toMatchObject({ effect: "said-before", size: "star", ops: [], atSec: 2 });
    });
});

describe("the archive's files", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "clips-archive-"));
        process.env.GENESIS_TOOLS_HOME = join(folder, "home");
    });

    afterEach(() => {
        if (home === undefined) {
            delete process.env.GENESIS_TOOLS_HOME;
        } else {
            process.env.GENESIS_TOOLS_HOME = home;
        }

        rmSync(folder, { recursive: true, force: true });
    });

    test("its own copy of a recording wins over the transcript folder", async () => {
        const research = join(folder, "research");
        mkdirSync(research);
        const file = (url: string) =>
            SafeJSON.stringify({ url, slug: "streamer-a", lang: "cs", segments: [{ start: 0, end: 0, text: "Ahoj" }] });
        writeFileSync(join(research, "one.json"), file(OLD.url));
        writeFileSync(join(research, "two.json"), file("https://www.youtube.com/watch?v=eeeeeeeeeee"));
        writeFileSync(join(research, "broken.json"), "{");
        await setTranscriptsDir(research);
        saveEntry(OLD);

        expect(loadEntries("streamer-a").map((item) => [item.id, item.date])).toEqual([
            ["aaaaaaaaaaa", "2026-03-02"],
            ["two", null],
        ]);
        expect(loadEntries("streamer-b")).toEqual([]);
    });
});

describe("the edges of the archive", () => {
    test("a link with a part behind # is still the same recording", () => {
        const url = "https://youtu.be/abcdefghijk#part";
        expect(sameRecording(url, linkAt(url, 10))).toBe(true);
        expect(sameRecording(url, "https://youtu.be/abcdefghijl#part")).toBe(false);
    });

    test("a full stop that stands alone ends a sentence", () => {
        const found = sentencesOf({ ...OLD, segments: [{ start: 1, end: 5, text: "Prvni veta . Druha veta ." }] });
        expect(found.map(({ text }) => text)).toEqual(["Prvni veta", "Druha veta"]);
    });

    test("the folder of transcripts is a folder, and it is saved as an absolute path", async () => {
        const folder = mkdtempSync(join(tmpdir(), "clips-transcripts-"));
        const file = join(folder, "a.txt");
        writeFileSync(file, "x");
        await expect(setTranscriptsDir(file)).rejects.toThrow("is not a folder");
        await setTranscriptsDir(relative(process.cwd(), folder));
        expect(transcriptsDir()).toBe(folder);
        rmSync(folder, { recursive: true, force: true });
    });
});
