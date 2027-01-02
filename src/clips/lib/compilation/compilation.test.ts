import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { clipSchema } from "../clip";
import { clipperOf, showClippers } from "../clipper";
import * as jsonFile from "../json-file";
import { writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { noteChapters, noteRecording } from "../recording";
import { viewerClipsSchema } from "../viewer-clips";
import { applyChange, type ChangeFacts, type PlanChange } from "./change";
import { chaptersOf } from "./chapters";
import { fillLines, NOTE_FIELDS } from "./fields";
import { firstSentence } from "./first-sentence";
import {
    changePlan,
    MOST_STEPS,
    newCompilation,
    noteBuilt,
    readCompilation,
    redoPlan,
    stepNames,
    undoPlan,
} from "./store";

let home: string;

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "compilation-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});

afterAll(() => {
    env.testing.unset("GENESIS_TOOLS_HOME");
    rmSync(home, { recursive: true, force: true });
});

const NAMES: Record<string, string> = { a: "The bridge", b: "The boss", c: "The cat" };
const facts: ChangeFacts = {
    clipName: (id) => NAMES[id] ?? null,
    hasNoteStyle: (style) => ["bar-plate", "strip", "none"].includes(style),
    hasTransition: (look) => ["cut", "crossfade", "whip"].includes(look),
    hasCaptionStyle: (style) => ["own", "none", "yellow-punch", "comic"].includes(style),
    hasHead: (clipId) => clipId === "a",
    toMovie: (_id, trim) => ({ fromSec: trim.fromSec + 10, toSec: trim.toSec + 10 }),
};

function changed(id: string, change: PlanChange) {
    const { plan, say } = applyChange(readCompilation(id), change, facts);
    return changePlan(id, { say, change: () => plan });
}

describe("the plan of a compilation", () => {
    test("each change is one step that is named, taken back and done again", () => {
        const { id, entries } = newCompilation({ title: "Best of the week", format: "16x9", clipIds: ["a", "b"] });
        const [first, second] = entries;
        expect(id).toBe("best-of-the-week");
        expect(stepNames(readCompilation(id))).toEqual({ undo: null, redo: null });

        changed(id, { op: "add", clipIds: ["c", "c"], at: 1 });
        const moved = changed(id, { op: "move", entry: second.id, to: 0 });
        expect(moved.entries.map((entry) => entry.clipId)).toEqual(["b", "a", "c", "c"]);
        expect(new Set(moved.entries.map((entry) => entry.id)).size).toBe(4);
        expect(stepNames(moved)).toEqual({ undo: "Move The boss", redo: null });

        // What a build made is no wish of a person, so Undo leaves it.
        const movie = { movie: "/m.mp4", stamp: "1", format: "16x9", parts: [], planned: {}, at: "2026-01-01" };
        noteBuilt(id, ({ built }) => ({ built: { ...built, draft: movie } }));
        const back = undoPlan(id);
        expect(back.entries.map((entry) => entry.clipId)).toEqual(["a", "c", "c", "b"]);
        expect(back.built.draft?.stamp).toBe("1");
        expect(stepNames(back)).toEqual({ undo: "Add 2 clips", redo: "Move The boss" });
        expect(redoPlan(id).entries[0].id).toBe(second.id);
        expect(() => redoPlan(id)).toThrow("nothing to do again");

        // The same choice again is no step.
        const same = changed(id, { op: "move", entry: second.id, to: 0 });
        expect(stepNames(same).undo).toBe("Move The boss");
        expect(changed(id, { op: "remove", entry: first.id }).entries).toHaveLength(3);
        expect(() => changed(id, { op: "remove", entry: first.id })).toThrow("No entry");
    });

    test("keeps the last steps only", () => {
        const { id } = newCompilation({ title: "Many", format: "9x16" });

        for (let n = 0; n <= MOST_STEPS + 3; n++) {
            changed(id, { op: "title", title: `Many ${n}` });
        }

        for (let n = 0; n < MOST_STEPS; n++) {
            undoPlan(id);
        }

        expect(readCompilation(id).title).toBe("Many 3");
        expect(() => undoPlan(id)).toThrow("nothing to take back");
    });

    test("a choice of one entry starts from what it shows, and goes back to the default", () => {
        const { id, entries } = newCompilation({ format: "1x1", clipIds: ["a"] });
        const [entry] = entries;
        changed(id, { op: "defaults", note: { style: "strip", holdSec: 6 }, transition: { look: "whip", ms: 400 } });
        const own = changed(id, { op: "note", entry: entry.id, note: { lines: ["{streamer}", "for {number}"] } });
        expect(own.entries[0].note).toMatchObject({
            style: "strip",
            holdSec: 6,
            lines: ["{streamer}", "for {number}"],
        });
        expect(changed(id, { op: "note", entry: entry.id, note: null }).entries[0].note).toBeNull();

        const trim = { fromSec: 1, toSec: 5 };
        expect(changed(id, { op: "trim", entry: entry.id, trim, clock: "played" }).entries[0].trim).toEqual({
            fromSec: 11,
            toSec: 15,
        });
        expect(changed(id, { op: "trim", entry: entry.id, trim }).entries[0].trim).toEqual(trim);
    });

    test("one caption style holds for every clip that has no other one, and a card keeps its look when its words change", () => {
        const { id, entries } = newCompilation({ format: "16x9", clipIds: ["a", "b"] });
        changed(id, { op: "defaults", captions: { style: "comic" } });
        const own = changed(id, { op: "captions", entry: entries[1].id, captions: { style: "own" } });
        expect([own.defaults.captions, ...own.entries.map((entry) => entry.captions)]).toEqual([
            ...[{ style: "comic" }, null, { style: "own" }],
        ]);
        expect(stepNames(own).undo).toBe("Captions of The boss");

        const look = { color: "#112233", heads: ["a"] };
        changed(id, { op: "intro", intro: { title: "Hello", seconds: 3, look } });
        // The window that knows only the words sends no look.
        const words = changed(id, { op: "intro", intro: { title: "Hello you", seconds: 4 } });
        expect(words.intro).toEqual({ title: "Hello you", seconds: 4, look });
        const plain = changed(id, { op: "intro", intro: { title: "Hello you", seconds: 4, look: null } });
        expect(plain.intro).toEqual({ title: "Hello you", seconds: 4 });
        expect(changed(id, { op: "intro", intro: null }).intro).toBeNull();
    });

    test("the music of the clips goes out of the whole video in one step, and comes back with Undo", () => {
        const { id, clipMusic } = newCompilation({ title: "With songs", format: "16x9", clipIds: ["a", "b"] });
        expect(clipMusic).toBe("keep");
        const out = changed(id, { op: "clip-music", clipMusic: "out" });
        expect([out.clipMusic, stepNames(out).undo]).toEqual(["out", "Music out of the clips"]);
        expect(undoPlan(id).clipMusic).toBe("keep");
    });

    test("refuses what the video could not show", () => {
        const { id, entries } = newCompilation({ format: "16x9", clipIds: ["a"] });
        const entry = entries[0].id;
        const refused: Array<[PlanChange, string]> = [
            [{ op: "add", clipIds: ["gone"] }, "No clip gone"],
            [{ op: "format", format: "4x3" }, "The formats are"],
            [{ op: "note", entry, note: { style: "neon" } }, "No style neon"],
            [{ op: "note", entry, note: { lines: ["by {nobody}"] } }, "The fields are {streamer}"],
            [{ op: "defaults", transition: { look: "star" } }, "No transition star"],
            [{ op: "defaults", captions: { style: "star" } }, "No caption style star"],
            [
                { op: "end", end: { text: "Bye", seconds: 3, look: { heads: ["b"] } } },
                "Nobody was cut out of the clip b",
            ],
            [{ op: "trim", entry, trim: { fromSec: 3, toSec: 3.2 } }, "at least 0.5 s"],
        ];

        for (const [change, why] of refused) {
            expect(() => changed(id, change)).toThrow(why);
        }

        expect(stepNames(readCompilation(id)).undo).toBeNull();
        expect(() => newCompilation({ format: "4x3" })).toThrow("No frame format");
    });
});

test("a title of two sentences is the first one", () => {
    const titles = {
        "The bridge fell. Nobody was on it, no": "The bridge fell",
        "Police vs. The fox": "Police vs. The fox",
        "What? The bridge fell. No": "What? The bridge fell",
        "Is he there? Yes": "Is he there?",
        "Charity stream, part 1: we go to the shop": "Charity stream, part 1: we go to the shop",
        "And then...": "And then...",
    };
    expect(Object.keys(titles).map((title) => firstSentence(title))).toEqual(Object.values(titles));
});

describe("the words of a note", () => {
    const say = (values: Record<string, string>) => (lines: string[]) =>
        fillLines(lines, (field) => values[field.id] ?? null);

    test("come from the clip, and a line that says nothing is left out", () => {
        const words = say({ streamer: "Alice", game: "Chess" });
        expect(words(["{streamer}", "clipped by {clipper}", "{game}"])).toEqual(["Alice", "Chess"]);
        expect(words(["{game} · {date}", "{clipper} | {streamer}", "Part of the week"])).toEqual([
            "Chess",
            "Alice",
            "Part of the week",
        ]);
        expect(words(["{clipper}", "  "])).toEqual([]);

        // A line is read at a glance, so a long title goes and the rest stays.
        const title = "How the whole town came to see one very small dog";
        expect(say({ title, game: "Chess" })(["{game} · {title}", "Chess · {title}", "{title}"])).toEqual([
            "Chess",
            "Chess",
        ]);
        expect(NOTE_FIELDS.map((field) => field.id)).toEqual([
            ...["streamer", "title", "game", "clipper", "date", "number"],
        ]);
    });

    test("name the viewer whose clip shows the same moment, unless the channel says no", () => {
        const viewer = (atSec: number, views: number, by: string | null) => ({
            ...{ atSec, durationSec: 30, title: "The fall", views, url: `https://clips.test/${atSec}`, by },
        });
        writeJsonFile(clipsDir("vods", "kick-7", "viewer-clips.json"), viewerClipsSchema, {
            ...{ version: 2, fetchedAt: "2026-01-01T00:00:00Z", total: 4 },
            clips: [viewer(100, 5, "bob"), viewer(110, 90, "carol"), viewer(105, 500, null), viewer(400, 900, "dave")],
        });
        const source = { site: "kick" as const, url: null, fromSec: 95, toSec: 140, startedAt: null, chat: null };
        const clip = { clippedBy: null, candidateId: "kick-7-range-95-140", streamer: "streamer-a", source };
        expect(clipperOf(clip)).toBe("carol");
        expect(clipperOf({ ...clip, source: { ...source, fromSec: 200, toSec: 240 } })).toBeNull();
        expect(clipperOf({ ...clip, candidateId: null, clippedBy: "erin" })).toBe("erin");

        showClippers("streamer-a", false);
        expect(clipperOf({ ...clip, clippedBy: "erin" })).toBeNull();
        showClippers("streamer-a", true);
        expect(clipperOf(clip)).toBe("carol");
    });
});

test("the game is the one that was on at this second, and nothing when the site names two without times", () => {
    const game = NOTE_FIELDS.find(({ id }) => id === "game");
    const seen = { site: "twitch", url: "https://twitch.test/1", title: "Night", streamer: "streamer-a" };
    noteRecording({ id: "twitch-1", ...seen });
    const clip = clipSchema.parse({
        ...{ version: 1, id: "x", title: "x", streamer: null, language: null, movie: "/x.mp4", durationSec: 30 },
        source: { site: "twitch", url: null, fromSec: 900, toSec: 930, chat: null },
        ...{ candidateId: "twitch-1-range-900-930", createdAt: "2026-01-01T00:00:00Z" },
    });
    const about = { number: 1, language: "en" };
    expect(game?.read(clip, about)).toBeNull();
    const [chess, tennis] = [
        { category: "Chess", fromSec: 0, toSec: 910 },
        { category: "Tennis", fromSec: 910, toSec: 5000 },
    ];
    noteChapters("twitch-1", [chess, tennis]);
    expect(game?.read(clip, about)).toBe("Tennis");
    noteChapters(
        "twitch-1",
        [chess, tennis].map((chapter) => ({ ...chapter, fromSec: 0, toSec: 5000 }))
    );
    expect(game?.read(clip, about)).toBeNull();
    noteChapters("twitch-1", [{ ...chess, category: "Just Chatting", toSec: 5000 }]);
    expect(game?.read(clip, about)).toBeNull();
    expect(game?.read({ ...clip, game: "Go" }, about)).toBe("Go");
});

describe("the chapters", () => {
    const parts = (...lengths: number[]) => {
        let at = 0;
        return lengths.map((length, index) => {
            const part = { entry: `e${index}`, title: `Clip ${index + 1}`, fromSec: at, toSec: at + length };
            at += length;
            return part;
        });
    };

    test("six clips are six lines that start with 0:00", () => {
        const { text, why } = chaptersOf(parts(40, 40, 40, 40, 40, 40));
        expect(why).toBeNull();
        expect(text.split("\n")).toEqual([
            ...["0:00 Clip 1", "0:40 Clip 2", "1:20 Clip 3", "2:00 Clip 4", "2:40 Clip 5", "3:20 Clip 6"],
        ]);
    });

    test("a short clip belongs to the chapter before it, and the intro to the first", () => {
        const late = parts(14, 20, 9.4, 30, 6).map((part) => ({
            ...part,
            fromSec: part.fromSec + 3,
            toSec: part.toSec + 3,
        }));
        expect(chaptersOf(late).chapters.map(({ atSec, title }) => [atSec, title])).toEqual([
            [0, "Clip 1"],
            [17, "Clip 2"],
            [46.4, "Clip 4"],
        ]);
        expect(chaptersOf(late.slice(0, 3))).toMatchObject({ chapters: [], text: "" });
    });

    test("fewer than three are none, with the reason", () => {
        expect(chaptersOf(parts(40, 40)).why).toContain("this video has 2 clips");
        expect(chaptersOf(parts(40, 3, 4, 5)).why).toContain("here is only one");
        expect(chaptersOf([]).why).toContain("0 clips");
    });
});

describe("a write of the plan that does not finish", () => {
    test("leaves the plan and its undo as they were", () => {
        const { id } = newCompilation({ title: "Broken write", format: "9x16" });
        changed(id, { op: "title", title: "A" });
        changed(id, { op: "title", title: "B" });
        const before = stepNames(readCompilation(id));
        const write = jsonFile.writeJsonFile;
        let calls = 0;
        // The second of the two files of one change cannot be written.
        const spy = spyOn(jsonFile, "writeJsonFile").mockImplementation(((path, schema, value) => {
            calls += 1;

            if (calls === 2) {
                throw new Error("ENOSPC");
            }

            return write(path, schema, value);
        }) as typeof write);

        try {
            expect(() => changed(id, { op: "title", title: "C" })).toThrow("ENOSPC");
        } finally {
            spy.mockRestore();
        }

        expect(readCompilation(id).title).toBe("B");
        expect(stepNames(readCompilation(id)).undo).toBe(before.undo);
        expect(undoPlan(id).title).toBe("A");
    });
});
