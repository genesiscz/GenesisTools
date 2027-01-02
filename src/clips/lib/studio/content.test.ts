import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, undoLastEdit } from "@app/recorder/lib/movie-client";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { rememberVoice } from "@genesiscz/utils/ai/media/voice-prints";
import { addClip } from "../add";
import { saveChannels } from "../channels";
import { readClip } from "../clip";
import { exportClip } from "../export-clip";
import { previewPost } from "../publishers/post-preview";
import { CHANNEL_ID, fakePosting, type TestPosting } from "../publishers/test-posting";
import { buildVideo } from "./build";
import { hasYes, videoNeeds } from "./check";
import { isWhole } from "./door";
import { extrasNow } from "./extras";
import { addFound } from "./found";
import { makeParts } from "./make";
import { billOf } from "./needs";
import { copyOf } from "./post";
import { acceptContent, acceptExtras, type ScriptChange, setScript } from "./script";
import { wordsKey } from "./spoken";
import { newVideo, readVideo } from "./store";
import { fakeDoor, sentence, speechFile, VOICE_ROW, yesTo } from "./test-video";
import type { StudioScene } from "./types";

/**
 * A movie is what its content is. Whatever name a file has, whoever put it in and whatever was done to it since: what nobody
 * said yes to does not go out, and a voice keeps its terms and its label.
 */

let home: string;
const before = process.env.GENESIS_TOOLS_HOME;
const signal = new AbortController().signal;
/** The parts are written by the hardware encoder of a Mac. */
const here = process.platform === "darwin" && Bun.which("ffmpeg") !== null;

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "studio-content-"));
    process.env.GENESIS_TOOLS_HOME = home;
});

afterAll(() => {
    if (before === undefined) {
        delete process.env.GENESIS_TOOLS_HOME;
    } else {
        process.env.GENESIS_TOOLS_HOME = before;
    }

    rmSync(home, { recursive: true, force: true });
});

async function ffmpeg(...args: string[]): Promise<void> {
    const run = Bun.spawn(["ffmpeg", "-v", "error", "-y", ...args], { stderr: "pipe", env: process.env });
    const said = await new Response(run.stderr).text();

    if ((await run.exited) !== 0) {
        throw new Error(said);
    }
}

const film = (path: string, color: string) =>
    ffmpeg("-f", "lavfi", "-i", `color=c=${color}:s=270x480:r=30:d=3`, "-pix_fmt", "yuv420p", path);

const NOBODY = "Nobody has said yes to what is in the movie beside its sentences";
const FORBIDDEN = "forbids to publish";
const paid = mediaOffers().find(({ provider }) => provider === "elevenlabs");
const bought = { accountId: "this-mac", provider: "elevenlabs", model: paid?.model ?? "", name: "v1" };

describe.skipIf(!here)("what a movie is", () => {
    let posting: TestPosting;
    let door: ReturnType<typeof fakeDoor>;
    let id: string;
    let count = 0;

    /** The renderer of the app: the movie with other bytes, as every rendering has. `meanwhile` happens while it runs. */
    let meanwhile = async () => {};
    const renderOf = (clipId: string) => async (argv: string[]) => {
        const out = argv.find((item) => item.endsWith(".mp4")) ?? "";
        count += 1;
        await ffmpeg("-i", readClip(clipId).movie, "-c", "copy", "-metadata", `comment=${count}`, out);
        await meanwhile();
        return { code: 0, stdout: '{"ok":true}', stderr: "" };
    };
    const exported = (clipId = `studio-${id}`) =>
        exportClip({ clip: readClip(clipId), deps: { renderExport: renderOf(clipId) }, signal });
    const set = (change: ScriptChange) => setScript({ videoId: id, revision: readVideo(id).revision, change });
    const one = (more: Partial<StudioScene> = {}) => {
        const { verdict: _verdict, ...scene } = sentence("s1", "This is one.", {
            shots: [{ id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to: 1 } } }],
            ...more,
        });
        return scene;
    };
    const build = async () => {
        await makeParts({ videoId: id, until: "voice", door, signal });
        await buildVideo({ videoId: id, door });
    };
    const written = async (change: ScriptChange) => {
        await set({ voice: bought, ...change });
        await yesTo(id, "s1");
        await build();
        await exported();
    };
    const look = async (clipId = `studio-${id}`) => {
        const asked = { clipId, channelId: CHANNEL_ID, platform: "facebook" as const };
        const { preview } = await previewPost(posting.deps, asked, signal);
        const why = preview.findings.filter(({ rule }) => rule === "studio").map(({ message }) => message);
        return { why, made: preview.madeByAi.made };
    };
    const seen = () => hasYes(readVideo(id), readVideo(id).scenes[0] as StudioScene, "post");
    /** He watches the movie and says yes to all that is in it. */
    const watched = async () => {
        const video = readVideo(id);
        const extras = await extrasNow(video, readClip(`studio-${id}`).movie);
        await acceptExtras({ videoId: id, key: extras?.key ?? "" });
        return extras?.parts ?? [];
    };
    const music = (from: string) =>
        addFound({
            ...{ videoId: id, id: "song", kind: "music", from, title: "Song", author: null },
            ...{ archive: "own", page: "made here", licence: "own", licenceText: "own" },
        });

    beforeEach(async () => {
        posting = fakePosting();
        meanwhile = async () => {};
        const accounts = [{ platform: "facebook" as const, url: "https://example.com/mixed" }];
        saveChannels({
            version: 1,
            channels: [{ id: CHANNEL_ID, name: "Mixed one", scope: { kind: "mixed" }, accounts }],
            publications: [],
        });
        count += 1;
        ({ id } = await newVideo({ series: "science", question: "What is it?", id: `content-${count}` }));
        const offers = [VOICE_ROW, ...(paid ? [paid] : [])];
        door = {
            ...fakeDoor(join(home, id), offers, (path, seconds, pitch = 0) => speechFile(path, seconds, pitch + count)),
        };
    });
    afterEach(() => posting.sites.stop());

    test("a music needs the yes of a person, and another file under its name needs another one", async () => {
        await music(speechFile(join(home, "song.wav"), 3, 50));
        await written({ scenes: [one()], music: { found: "song", volume: 1 } });
        expect((await look()).why).toEqual([expect.stringContaining(`${NOBODY}: the music "Song"`)]);
        expect(await watched()).toEqual(['the music "Song"']);
        expect((await look()).why).toEqual([]);

        // An agent takes in another one under the same name. The script says the same as before.
        await music(speechFile(join(home, "other.wav"), 3, 51));
        await build();
        await exported();
        expect((await look()).why).toEqual([expect.stringContaining(NOBODY)]);
        await watched();
        expect((await look()).why).toEqual([]);

        // The file itself is exchanged, and nothing else knows of it.
        speechFile(readVideo(id).found[0]?.file.path ?? "", 3, 52);
        await set({ scenes: [one({ picked: { voice: "other" } })] });
        await expect(buildVideo({ videoId: id, door })).rejects.toThrow('The music "Song" is another file now');
    }, 90_000);

    test("a voice of macOS stays one as a music, also when he says yes to it", async () => {
        const song = speechFile(join(home, "say.wav"), 3, 60);
        await rememberVoice({ path: song, provider: "macos", model: "system", name: "Daniel", scope: null });
        const louder = join(home, "say.m4a");
        await ffmpeg("-ss", "0.4", "-i", song, "-af", "volume=-9dB", "-c:a", "aac", "-b:a", "96k", louder);
        await music(louder);
        expect(readVideo(id).found[0]?.voices).toEqual([{ provider: "macos", model: "system", name: "Daniel" }]);
        await written({ scenes: [one()], music: { found: "song", volume: 1 } });
        await watched();
        expect(await look()).toEqual({ why: [expect.stringContaining(FORBIDDEN)], made: true });
    }, 90_000);

    test("a film is known by its content: another one is not built, and it ends the yes", async () => {
        const path = join(home, "own.mp4");
        await film(path, "blue");
        const shots = [{ id: "a", fromWord: 0, see: { from: "movie" as const, path, fromSec: 0, sha: "forged" } }];
        await written({ scenes: [one({ shots })] });
        expect((await look()).why).toEqual([]);
        expect(seen()).toBe(true);

        await film(path, "red");
        await expect(buildVideo({ videoId: id, door })).rejects.toThrow("The film is another file now");
        await set({ scenes: [one({ shots })] });
        expect(seen()).toBe(false);
        await build();
        await exported();
        expect((await look()).why).toEqual([expect.stringContaining("still needs your yes")]);
    }, 90_000);

    test("a folder is no file to take in", async () => {
        await expect(music(home)).rejects.toThrow("is no file that can be taken in");
    });

    test("a changed copy of a movie is known by its voice, and it waits for the eyes of a person", async () => {
        await set({ voice: bought, scenes: [one()] });
        await yesTo(id, "s1");
        await build();

        for (const { file, provider, model } of door.list) {
            const scope = `clips/studio/${id}/s1/voice`;
            await rememberVoice({ path: file?.path ?? "", provider, model, name: "v1", scope });
        }

        const { path } = await exported();
        const again = join(home, `again-${id}.mp4`);
        await ffmpeg("-i", path, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "96k", again);
        const { clip } = await addClip({ input: again, transcribe: false });
        expect(clip.origin).toEqual({ kind: "file" });
        expect(clip.voices).toEqual([{ provider: "elevenlabs", model: bought.model, name: "v1" }]);
        const { path: out } = await exported(clip.id);
        expect(await look(clip.id)).toEqual({
            why: [expect.stringContaining("changed copy of the video")],
            made: true,
        });
        await acceptContent({ videoId: id, key: copyOf(out)?.key ?? "", what: "a copy" });
        expect(await look(clip.id)).toEqual({ why: [], made: true });
    }, 90_000);

    test("a sound that somebody puts into the edit waits for a yes, and so does the next one", async () => {
        await written({ scenes: [one()] });
        expect((await look()).why).toEqual([]);
        const { movie } = readClip(`studio-${id}`);
        const file = speechFile(join(home, "over.wav"), 1, 70);
        await applyEdit(movie, [{ op: "voiceover", at: 0, file, label: "Intro" }]);
        await exported();
        expect((await look()).why).toEqual([expect.stringContaining('the sound "Intro"')]);
        await watched();
        expect((await look()).why).toEqual([]);

        // A voice of macOS is found in the sound itself, however quiet it plays.
        const spoken = speechFile(join(home, "narrator.wav"), 1, 72);
        await rememberVoice({ path: spoken, provider: "macos", model: "system", name: "Daniel", scope: null });
        await applyEdit(movie, [{ op: "voiceover", at: 0.2, file: spoken, volume: 0.01 }]);
        await exported();
        await watched();
        expect(await look()).toEqual({ why: [expect.stringContaining(FORBIDDEN)], made: true });

        // The edit stays the same, and the file that it plays is another one.
        speechFile(file, 1, 71);
        await exported();
        expect((await look()).why[0]).toContain(NOBODY);
    }, 90_000);

    test("a change of the edit while it is exported stops the export, also one that was taken back", async () => {
        await written({ scenes: [one()] });
        const { movie } = readClip(`studio-${id}`);
        meanwhile = async () => {
            await applyEdit(movie, [{ op: "text", from: 0.1, to: 0.6, text: "5000 t", x: 0.5, y: 0.2 }]);
        };
        await expect(exported()).rejects.toThrow("changed the edit while it was exported");
        expect((await look()).why).toEqual([]);

        // The same words stand in the edit at the end as at the start, and the export still drew something else.
        meanwhile = async () => {
            await applyEdit(movie, [{ op: "text", from: 0.6, to: 0.9, text: "6000 t", x: 0.5, y: 0.3 }]);
            await undoLastEdit(movie);
        };
        await expect(exported()).rejects.toThrow("changed the edit while it was exported");
    }, 90_000);

    test("the voice of a program is no recording of a person, whoever says so", async () => {
        const path = speechFile(join(home, "me.wav"), 2, 80);
        await rememberVoice({ path, provider: "macos", model: "system", name: "Daniel", scope: null });
        const spoken = { path, sha: "x", of: wordsKey("This is one."), by: null };
        const { revision } = readVideo(id);
        const change = { scenes: [one({ spoken })] };
        await expect(setScript({ videoId: id, revision, change, isPerson: () => true })).rejects.toThrow(
            "is a voice that a program made here (Daniel, macos)"
        );
    });

    test("a paid voice whose file is gone or exchanged is on the bill again, as another take", async () => {
        door = { ...door, hasFile: isWhole };
        const costly = { ...door, costsOf: () => "money" as const };
        await set({ voice: bought, scenes: [one()] });
        await yesTo(id, "s1");
        await makeParts({ videoId: id, until: "voice", door, signal });
        const voice = () => videoNeeds(readVideo(id), costly, "voice")[0];
        expect(voice()?.state).toBe("have");
        const path = door.list[0]?.file?.path ?? "";
        copyFileSync(path, join(home, "kept.wav"));
        speechFile(path, 1, 90);
        expect(voice()).toMatchObject({
            state: "to-make",
            wish: { take: 2 },
            why: expect.stringContaining("made again"),
        });
        expect(billOf(videoNeeds(readVideo(id), costly, "voice")).wishes.length).toBe(1);
        copyFileSync(join(home, "kept.wav"), path);
        expect(voice()?.state).toBe("have");
    });
});
