import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { openProject } from "@app/recorder/lib/edit";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { Storage } from "@genesiscz/utils/storage/storage";
import { testChildEnv } from "@genesiscz/utils/test/child-env";
import { z } from "zod";
import { splitBleeps } from "./audience/split-old";
import { pausedNow, readAuto, setPaused } from "./auto";
import { clipRows, listClips, readClip, saveClip } from "./clip";
import { onClip } from "./clip-line";
import { acceptProposals, dropProposals, proposeForMovie } from "./clip-proposals";
import { editMarks, readSteps, saveSteps, standingStep } from "./clip-state";
import { coverPathFor, readCover } from "./cover";
import { type Fact, readFacts, saveFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { changeJsonFile, readJsonFile, writeJsonFile } from "./json-file";
import { readOwnStyles, saveOwnStyle } from "./own-styles";
import { clipDir, clipsDir, openPath, proposalsPathFor, savedPath, stepsPathFor, streamerPath } from "./paths";
import { backOps, changePieces } from "./pieces";
import { isTouched, editMarks as leftMarks } from "./prepare/draft-mark";
import { readDraft, saveDraft } from "./prepare/state";
import { type Proposal, readProposals, saveProposals, type TunedEntry } from "./proposals";
import { profilesDir, profilesDirNow } from "./settings";
import { providerOfUrl } from "./sites";
import { markedPause, markPause, readyMark } from "./stop-mark";
import { changeStreamerMemory, readStreamerMemory } from "./streamer-memory";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "./test-facts";
import { trimState } from "./trim";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-json-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const raw = (path: string) => SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

test("the clips folder of a test is never the real one", () => {
    env.testing.unset("GENESIS_TOOLS_HOME");

    // Refused, or a throwaway home that the test process brings along. The account's own home is the one wrong answer.
    for (const folder of [() => clipsDir(), () => clipDir("clip-a")]) {
        let path = "";

        try {
            path = folder();
        } catch (error) {
            expect(String(error)).toContain("REAL ~/.genesis-tools");
            continue;
        }

        expect(path).toContain("clips");
        expect(path.startsWith(join(userInfo().homedir, ".genesis-tools"))).toBe(false);
    }
});

describe("a saved file that several programs change", () => {
    test("two processes at once lose no answer", async () => {
        const EACH = 60;
        const code = `
            const { changeStreamerMemory } = await import(${SafeJSON.stringify(join(import.meta.dir, "streamer-memory.ts"))});
            const { learn } = await import(${SafeJSON.stringify(join(import.meta.dir, "habit.ts"))});
            for (let i = 0; i < ${EACH}; i += 1) {
                changeStreamerMemory("streamer-a", (now) => learn(now, "punch-in", "accepted"));
                await Bun.sleep(1);
            }`;
        const both = [1, 2].map(() =>
            // A child gets the environment of the start of this process, so the home of the test is named again.
            Bun.spawn([process.execPath, "-e", code], {
                cwd: join(import.meta.dir, "../../.."),
                env: testChildEnv({ GENESIS_TOOLS_HOME: join(folder, "home") }),
                stderr: "inherit",
            })
        );
        expect(await Promise.all(both.map((child) => child.exited))).toEqual([0, 0]);
        expect(readStreamerMemory("streamer-a").effects["punch-in"].accepted).toBe(2 * EACH);
        expect(readdirSync(clipsDir("streamers"))).toEqual(["streamer-a.json"]);
    }, 30_000);

    test("a field of a newer version stays, also in a row of a list, and a key that was taken out goes", () => {
        const path = streamerPath("streamer-a");
        changeStreamerMemory("streamer-a", () => ({ captionY: 0.7 }));
        writeFileSync(path, SafeJSON.stringify({ ...raw(path), later: { on: true } }));
        changeStreamerMemory("streamer-a", () => ({ captionY: null }));
        expect(raw(path)).toMatchObject({ captionY: null, later: { on: true } });

        const list = join(folder, "list.json");
        const schema = z.object({ rows: z.array(z.object({ id: z.string(), note: z.string().optional() })) });
        writeFileSync(list, SafeJSON.stringify({ rows: [{ id: "a", note: "old", size: 3 }, { id: "b" }] }));
        changeJsonFile(list, schema, () => ({ rows: [{ id: "b" }, { id: "a" }] }));
        expect(raw(list)).toEqual({ rows: [{ id: "b" }, { id: "a", size: 3 }] });
    });

    test("a file that is no JSON any more is kept aside before it is written again", () => {
        const path = join(folder, "broken.json");
        writeFileSync(path, '{"rows": [');
        writeJsonFile(path, z.object({ rows: z.array(z.string()) }), { rows: ["a"] });
        expect(raw(path)).toEqual({ rows: ["a"] });
        expect(readdirSync(folder).filter((name) => name.startsWith("broken.json.corrupt-"))).toHaveLength(1);
    });
});

/** One clip with everything beside it, as an older version left it (paths with their home) or as this one does. */
function clipIn(id: string, { old }: { old: boolean }): string {
    const dir = clipDir(id);
    const movie = join(dir, "movie.mp4");
    const chat = clipsDir("vods", "twitch-1", "chat.jsonl");
    mkdirSync(dir, { recursive: true });
    mkdirSync(clipsDir("vods", "twitch-1"), { recursive: true });
    writeFileSync(movie, "movie");
    writeFileSync(chat, "");
    saveClip({
        version: 1,
        id,
        title: "A long night",
        streamer: "streamer-a",
        language: "en",
        movie,
        durationSec: 30,
        source: { site: "twitch", url: null, fromSec: 100, toSec: 130, chat },
        candidateId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
    });
    saveFacts({ ...factsWith([]), movie });
    const project = writeProject(
        join(dir, "movie.edit.json"),
        wholeProject({ video: movie, durationUs: 30e6, ...SOURCE })
    );
    const mark = editMarks(project)[old ? 1 : 0];
    const list = saveProposals({ version: 1, movie, proposals: [], edit: mark });
    saveSteps(movie, [{ edit: mark, say: "Zoom", file: list }]);
    saveDraft({
        version: 1,
        clipId: id,
        sourceId: "twitch-1",
        state: "draft",
        notes: [],
        left: leftMarks(movie)[old ? 1 : 0],
        quality: "low",
        preview: movie,
        poster: null,
        preparedAt: "2026-01-01T00:00:00.000Z",
    });

    if (old) {
        for (const name of readdirSync(dir).filter((item) => item.endsWith(".json"))) {
            const text = readFileSync(join(dir, name), "utf8");
            writeFileSync(join(dir, name), text.replaceAll("~clips/", `${clipsDir()}/`));
        }
    }

    return id;
}

describe("a home that was copied or moved", () => {
    for (const old of [false, true]) {
        test(`opens every clip ${old ? "of an older version" : "of this version"}`, async () => {
            const id = clipIn("clip-a", { old });
            const text = readFileSync(join(clipDir(id), "clip.json"), "utf8");
            expect(text.includes(folder)).toBe(old);
            const before = (await openProject(readClip(id).movie)).project;
            expect(standingStep(readClip(id).movie, before).index).toBe(0);
            renameSync(join(folder, "home"), join(folder, "elsewhere"));
            env.testing.set("GENESIS_TOOLS_HOME", join(folder, "elsewhere"));

            const clip = readClip(id);
            expect(clip.movie).toBe(join(clipDir(id), "movie.mp4"));
            expect(existsSync(clip.source.chat ?? "")).toBe(true);
            expect(readFacts(clip.movie)?.movie).toBe(clip.movie);
            expect(readProposals(clip.movie)?.movie).toBe(clip.movie);
            const { project } = await openProject(clip.movie);
            expect(project.source.video).toBe(clip.movie);
            const draft = readDraft(id);
            expect(draft?.preview).toBe(clip.movie);
            // Nobody changed the clip, so a run may still go on with it.
            expect(draft && isTouched(draft, clip.movie)).toBe(false);
            expect(readSteps(clip.movie)).toHaveLength(1);
            // An older mark holds the old home, so the names of the steps are lost with it. The clip itself is not.
            expect(standingStep(clip.movie, project).index).toBe(old ? -1 : 0);
        });
    }

    test("a copy never reads or writes the clips of the original", () => {
        const id = clipIn("clip-a", { old: true });
        cpSync(join(folder, "home"), join(folder, "copy"), { recursive: true });
        env.testing.set("GENESIS_TOOLS_HOME", join(folder, "copy"));
        expect(readClip(id).movie.startsWith(join(folder, "copy"))).toBe(true);
    });

    test("a person's words stay as he wrote them, also when they read like a path", () => {
        const id = clipIn("clip-b", { old: false });
        const title = "~clips/intro";
        const saved = saveClip({ ...readClip(id), title });
        expect(saved.title).toBe(title);
        expect(readClip(id).title).toBe(title);
        expect(raw(join(clipDir(id), "clip.json"))).toMatchObject({ title, movie: `~clips/clips/${id}/movie.mp4` });
    });

    test("the picture of the game beside a cover opens in another home", () => {
        const id = clipIn("clip-g", { old: false });
        const movie = join(clipDir(id), "movie.mp4");
        const cover = { of: "1:1", verdict: "show", reasons: [], png: null, atSec: null, head: null, quality: null };
        writeFileSync(
            coverPathFor(movie),
            SafeJSON.stringify({
                version: 1,
                ...cover,
                game: `~clips/clips/${id}/game.jpg`,
                madeAt: "2026-01-01T00:00:00Z",
            })
        );
        expect(readCover(movie)?.game).toBe(join(clipDir(id), "game.jpg"));
        expect(saveClip({ ...readClip(id), game: "GTA VI" }).game).toBe("GTA VI");
    });

    test("a clip whose folder was renamed finds the movie that moved with it", () => {
        const id = clipIn("clip-c", { old: false });
        renameSync(clipDir(id), clipDir("clip-d"));
        expect(readClip("clip-d").movie).toBe(join(clipDir("clip-d"), "movie.mp4"));
    });

    test("both readers of the profiles folder name the same folder", async () => {
        await new Storage("clips").setConfigValue("profilesDir", "~clips/profiles");
        expect(await profilesDir()).toBe(clipsDir("profiles"));
        expect(profilesDirNow()).toBe(clipsDir("profiles"));
    });

    test("a file that replaces another with the same size and time is read again", () => {
        const [path, other] = [join(folder, "same.json"), join(folder, "other.json")];
        const at = new Date("2026-01-01T00:00:00Z");
        const remember = fileMemory<string>(5);
        const read = () => remember(path, () => readFileSync(path, "utf8"));
        writeFileSync(path, "one");
        utimesSync(path, at, at);
        expect(read()).toBe("one");
        writeFileSync(other, "two");
        utimesSync(other, at, at);
        renameSync(other, path);
        expect(read()).toBe("two");
    });

    test("a caption style saved again under its title replaces the one of the old file", () => {
        const look = textLookSchema.parse({});
        mkdirSync(clipsDir(), { recursive: true });
        writeFileSync(
            clipsDir("caption-styles.json"),
            SafeJSON.stringify({ version: 1, styles: [{ id: "calm", title: "Calm", look }] })
        );
        expect(saveOwnStyle("Calm", look).id).toBe("calm");
        expect(readOwnStyles().filter((style) => style.title === "Calm")).toHaveLength(1);
    });

    test("only the site's own hosts name a Twitch recording", () => {
        expect(providerOfUrl("https://m.twitch.tv/videos/1")).toBe("twitch");
        expect(providerOfUrl("https://eviltwitch.tv/videos/1")).toBeNull();
    });

    test("a path outside the clips stays as it is", () => {
        expect(savedPath("/Volumes/Work/stream.mp4")).toBe("/Volumes/Work/stream.mp4");
        expect(savedPath("clips")).toBe("clips");
        expect(openPath(savedPath(clipsDir("sounds", "a.wav")))).toBe(clipsDir("sounds", "a.wav"));
        // The command line of a program that a killed service left behind: cut to its last path, nobody knew it again.
        const command = `/Applications/Tool.app/tool --out ${clipsDir("clips", "a", ".a.part.mp4")} --size 1080x1920`;
        expect(openPath(savedPath(command))).toBe(command);
    });
});

/** A webcam in the corner of a game, a loud moment, and seconds of nothing at the end. */
const TALK: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 0.9 },
    ...heads(0, 30, () => HEAD, null),
    ...speech(1, "Dámy a pánové, dneska to konečně dáme."),
    ...speech(21, "To není možné, já končím."),
    { kind: "loudness", atSec: 20, z: 4.4 },
    { kind: "sound", fromSec: 19.9, toSec: 20.7, label: "shout", score: 0.8 },
];

describe("one clip that two change at once", () => {
    let movie = "";

    beforeEach(() => {
        movie = readClip(clipIn("clip-a", { old: false })).movie;
        saveFacts({ ...factsWith(TALK), movie });
    });

    const stateOf = async (effect: string) =>
        (await proposeForMovie(movie)).proposals.find((item) => item.effect === effect)?.state;
    const idsOf = async (...effects: string[]) => {
        const { proposals } = await proposeForMovie(movie);
        return effects.map((effect) => proposals.find((item) => item.effect === effect)?.id ?? `no ${effect}`);
    };
    const edit = async () => (await openProject(movie)).project;

    test("two answers in one program are both in the list and in the edit", async () => {
        const [cut, words] = await idsOf("good-part", "acting-captions");
        await Promise.all([acceptProposals(movie, [cut]), acceptProposals(movie, [words])]);
        expect([await stateOf("good-part"), await stateOf("acting-captions")]).toEqual(["accepted", "accepted"]);
        await dropProposals(movie, [cut]);
        expect((await edit()).clips).toMatchObject([{ fromUs: 0, toUs: 30_000_000 }]);
        expect((await edit()).texts?.length).toBeGreaterThan(0);
    });

    test("an answer in a command and one in the service are both there, however often each one changes its mind", async () => {
        const code = `
            const { acceptProposals, dropProposals, proposeForMovie } = await import(${SafeJSON.stringify(join(import.meta.dir, "clip-proposals.ts"))});
            const movie = ${SafeJSON.stringify(movie)};
            const id = async () => (await proposeForMovie(movie)).proposals.find((item) => item.effect === "acting-captions").id;
            process.stdout.write("ready");
            for (let i = 0; i < 3; i += 1) {
                await acceptProposals(movie, [await id()]);
                if (i < 2) await dropProposals(movie, [await id()]);
            }`;
        const child = Bun.spawn([process.execPath, "-e", code], {
            cwd: join(import.meta.dir, "../../.."),
            env: testChildEnv({ GENESIS_TOOLS_HOME: join(folder, "home") }),
            stdout: "pipe",
            stderr: "inherit",
        });
        await child.stdout.getReader().read();

        for (let i = 0; i < 3; i += 1) {
            await acceptProposals(movie, await idsOf("good-part"));

            if (i < 2) {
                await dropProposals(movie, await idsOf("good-part"));
            }
        }

        expect(await child.exited).toBe(0);
        expect([await stateOf("good-part"), await stateOf("acting-captions")]).toEqual(["accepted", "accepted"]);
    }, 30_000);

    /** What two answers at once left until 2026-12-28: the edit of both, and the list and the steps of only one. */
    async function lose(effect: string): Promise<void> {
        const [id] = await idsOf(effect);
        const kept = [proposalsPathFor(movie), stepsPathFor(movie)].map((path) => ({
            path,
            text: existsSync(path) ? readFileSync(path, "utf8") : null,
        }));
        await acceptProposals(movie, [id]);

        for (const { path, text } of kept) {
            text === null ? rmSync(path) : writeFileSync(path, text);
        }
    }

    test("a cut whose answer was lost is a cut of the person, he can undo it, and the effects beside it still go out", async () => {
        await acceptProposals(movie, await idsOf("acting-captions"));
        await lose("good-part");
        const whole = 30;
        const [own, ...more] = (await trimState(readClip("clip-a"))).ownCuts;
        expect(more).toEqual([]);
        expect(own).toMatchObject({ toSec: whole, say: expect.stringMatching(/s are cut out at 0:\d\d$/) });
        await dropProposals(movie, await idsOf("acting-captions"));
        expect((await edit()).clips.at(-1)?.toUs).toBe(Math.round(own.fromSec * 1e6));
        await changePieces(movie, (project) => backOps(project, own), "back");
        expect((await edit()).clips).toMatchObject([{ fromUs: 0, toUs: whole * 1e6 }]);
        expect((await trimState(readClip("clip-a"))).ownCuts).toEqual([]);
    });

    test("a text whose answer was lost is on again, so its switch takes it out", async () => {
        await lose("acting-captions");
        expect((await edit()).texts?.length).toBeGreaterThan(0);
        expect(await stateOf("acting-captions")).toBe("accepted");
        await dropProposals(movie, await idsOf("acting-captions"));
        expect((await edit()).texts ?? []).toEqual([]);
    });
});

test("a clip that this version cannot read is a row with its reason and takes no other clip away", () => {
    clipIn("clip-a", { old: false });
    clipIn("clip-b", { old: false });
    const path = join(clipDir("clip-b"), "clip.json");
    writeFileSync(path, SafeJSON.stringify({ ...raw(path), version: 9 }));
    expect(listClips().map((clip) => clip.id)).toEqual(["clip-a"]);
    expect(clipRows().find((row) => !row.ok)).toMatchObject({ path, why: expect.stringContaining("version") });
    expect(() => readJsonFile(path, z.object({ version: z.literal(1) }))).toThrow("does not fit its schema");
});

describe("the limits and Stop all", () => {
    const limits = () => new Storage("clips");

    test("one value that does not fit leaves the others", async () => {
        await limits().setConfigValue("auto", { paused: true, waiting: "bad", keepFreeGb: 100 });
        expect(await readAuto()).toMatchObject({ paused: true, waiting: 16, keepFreeGb: 100 });
    });

    test("a mark that cannot be read is said once, and a missing one never", async () => {
        const warned = spyOn(logger, "warn");

        try {
            expect(markedPause()).toBeNull();
            expect(warned).not.toHaveBeenCalled();
            mkdirSync(clipsDir("stopped.json"), { recursive: true });
            expect(markedPause()).toBeNull();
            expect(markedPause()).toBeNull();
            expect(warned).toHaveBeenCalledTimes(1);
        } finally {
            warned.mockRestore();
        }
    });

    test("counts now when a full disk keeps neither the settings nor a mark", async () => {
        const full = spyOn(Storage.prototype, "atomicConfigUpdate").mockRejectedValue(
            Object.assign(new Error("no space left"), { code: "ENOSPC" })
        );

        try {
            expect(await setPaused(true)).toBe(false);
            expect(pausedNow()).toBe(true);
            expect((await readAuto()).paused).toBe(true);
        } finally {
            full.mockRestore();
        }

        expect(await setPaused(false)).toBe(true);
        expect(pausedNow()).toBe(false);
    });

    test("is not said to be saved while an old mark that cannot be written says the opposite", async () => {
        readyMark();
        markPause("goesOn");
        chmodSync(clipsDir("stopped.json"), 0o400);

        try {
            expect(await setPaused(true)).toBe(false);
            expect(pausedNow()).toBe(true);
        } finally {
            chmodSync(clipsDir("stopped.json"), 0o600);
            await setPaused(false);
        }
    });
});

describe("a saved list of before, split in memory", () => {
    const op = { op: "audioMute" as const, id: "movie-0", from: "0:12", to: "12.4s" };
    const old: Proposal = {
        ...{ id: "bleep-121", effect: "bleep", atSec: 12, toSec: 12.4, momentSec: 12.1, size: "small", score: 0.7 },
        ...{ reason: "Cover a word", ops: [op], variant: "bleep", state: "accepted" },
        variants: [],
    };
    const tuned = [
        { effect: "bleep", momentSec: 12.1, values: { wider: 0.1 } },
        { effect: "bleep", momentSec: 40, values: { wider: 0.2 } },
    ];
    const split = (proposal: Proposal = old, saved: TunedEntry[] = tuned) =>
        splitBleeps({ version: 1, movie: "movie.mp4", proposals: [proposal], tuned: saved });

    test("reads a time written as text", () => {
        expect(split().proposals.map(({ atSec, toSec, ops }) => [atSec, toSec, ops.length])).toEqual([[12, 12.4, 1]]);
    });

    test("keeps the choice for a word that it does not replace", () => {
        expect(split().tuned?.map((entry) => entry.momentSec)).toEqual([40, 12.07]);
    });

    test("takes no choice of the word beside it", () => {
        const beside = { effect: "bleep", momentSec: 12.6, values: { wider: 0.2 } };
        expect(split(old, [beside]).tuned).toEqual([beside, expect.objectContaining({ momentSec: 12.07 })]);
        expect(split(old, [beside]).proposals[0]?.values?.wider).toBeUndefined();
        // One that he changed finds its own again, the nearest, also when its moment has moved.
        const changed = split({ ...old, tuned: { wider: 0.1 } }, [
            beside,
            { ...beside, momentSec: 12.3, values: { wider: 0.1 } },
        ]);
        expect(changed.tuned?.map((entry) => [entry.momentSec, entry.values.wider])).toEqual([
            [12.6, 0.2],
            [12.07, 0.1],
        ]);
    });
});

test("a change that waited too long for the line of its clip gives up and never runs", async () => {
    const movie = join(folder, "line.mp4");
    const first = Promise.withResolvers<void>();
    const ran: string[] = [];
    const stuck = onClip(movie, () => first.promise);
    const late = onClip(movie, async () => void ran.push("late"), { waitMs: 20 });
    // Raced: a change that waits for ever must fail this test, not hang it.
    await expect(Promise.race([late, Bun.sleep(2000)])).rejects.toThrow("Somebody else changes this clip");
    const next = onClip(movie, async () => void ran.push("next"));
    // The one that gave up does not open the line for the one behind it.
    await Bun.sleep(20);
    expect(ran).toEqual([]);
    first.resolve();
    await Promise.all([stuck, next]);
    expect(ran).toEqual(["next"]);
});
