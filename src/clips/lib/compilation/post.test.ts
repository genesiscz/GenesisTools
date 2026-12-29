import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { loadImage } from "@napi-rs/canvas";
import { readClip, saveClip } from "../clip";
import { clipDir, transcriptPathFor } from "../paths";
import { youtubeFindings } from "../publishers/youtube/form";
import { chaptersOf } from "./chapters";
import { changeCompilation } from "./edit-plan";
import { postOfVideoClip, videoPost, writePost } from "./post";
import { newCompilation, readCompilation } from "./store";
import { proposals, thumbnailPicture } from "./thumbnail";

const here = Bun.which("ffmpeg") !== null;
let home: string;

const words = (name: string, streamer: string) => ({
    ...{ hook: `Hook of ${name}`, name: `Name of ${name}`, said: null },
    ...{ streamer, url: `https://example.com/${streamer}/videos/1` },
});

describe("the post of a video", () => {
    test("six clips give six chapter lines, one credit line for each streamer and titles from the hooks", () => {
        const parts = ["a", "b", "c", "d", "e", "f"].map((name, index) => ({
            ...{ entry: name, title: `Clip ${name}`, fromSec: index * 40, toSec: index * 40 + 40 },
        }));
        const { text: chapters } = chaptersOf(parts);
        const clips = parts.map((part, index) => words(part.entry, index < 3 ? "alice" : "streamer-a"));
        const post = writePost({ title: "New compilation", language: "en" }, clips, chapters);
        expect(post.madeText.split("\n").filter((row) => /^\d+:\d\d /u.test(row))).toHaveLength(6);
        expect(post.credits).toEqual([
            "alice: https://example.com/alice/videos/1",
            "streamer-a: https://example.com/streamer-a/videos/1",
        ]);
        expect(post.madeText).toContain("Clips from:\nalice:");
        expect(post.titles[0]).toBe("Hook of a");
        expect(writePost({ title: "My <week>", language: "en" }, clips, "").titles[0]).toBe("My week");
        expect(writePost({ title: "<<>>", language: "en" }, [], "").titles).toEqual(["Video"]);
    });

    test("a wide video is no Short for YouTube, and nothing about it stops the post", () => {
        const content = { title: "The week", caption: "x", tags: [], settings: {} } as never;
        const clip = {
            ...{ durationSec: 240, width: 1920, height: 1080, bytes: 1e8, fps: 30 },
            ...{ codec: "h264", audioCodec: "aac", container: "mp4" },
        } as never;
        const found = youtubeFindings(clip, content, null);
        expect(found.find(({ rule }) => rule === "shorts")?.status).toBe("check");
        expect(found.filter(({ status }) => status !== "check" && status !== "ok")).toEqual([]);
    });
});

describe.skipIf(!here)("the post and the picture of a video on this Mac", () => {
    setDefaultTimeout(60_000);
    const ids = ["clip-a", "clip-b"];

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), "compilation-post-"));
        env.testing.set("GENESIS_TOOLS_HOME", home);

        for (const [index, id] of ids.entries()) {
            const movie = join(clipDir(id), "movie.mp4");
            mkdirSync(clipDir(id), { recursive: true });
            await runVideoCommand({
                command: [
                    ..."ffmpeg -v error -nostdin -y -f lavfi -i".split(" "),
                    `testsrc2=s=640x360:r=30:d=3`,
                    ..."-c:v mpeg4".split(" "),
                    movie,
                ],
            });
            writeFileSync(
                transcriptPathFor(movie),
                SafeJSON.stringify({ segments: [{ start: 0.2, end: 2, text: `That was number ${index + 1}.` }] })
            );
            writeProject(
                projectPathFor(movie),
                wholeProject({ video: movie, durationUs: 3e6, width: 640, height: 360 })
            );
            saveClip({
                ...{ version: 1, id, title: `Clip ${index + 1}`, streamer: "streamer-a", language: "en", movie },
                durationSec: 3,
                source: { site: "file", url: "https://example.com/videos/1", fromSec: 0, toSec: 3, chat: null },
                ...{ candidateId: null, createdAt: "2026-01-01T00:00:00Z", origin: { kind: "file" } },
            });
        }
    });
    afterAll(() => {
        env.testing.unset("GENESIS_TOOLS_HOME");
        rmSync(home, { recursive: true, force: true });
    });

    test("a title and a text of its own win, and the clip of the video gets them for its post", async () => {
        const { id } = newCompilation({ title: "A week", format: "16x9", clipIds: ids });
        const made = await videoPost(id);
        expect(made.title).toBe("A week");
        expect(made.text).toContain("That was number 1");
        expect(made.saved).toBe(false);
        await changeCompilation(id, { op: "post", post: { title: "Mine", text: "" } });
        const clip = await postOfVideoClip({ origin: { kind: "compilation", compilation: id } });
        expect(clip).toEqual({ title: "Mine", text: made.text });
        expect(await postOfVideoClip({ origin: { kind: "file" } })).toBeNull();
    });

    test("a rude word of a clip is in no title and no chapter of a video that not only grown-ups watch", async () => {
        const clip = readClip(ids[0]);
        const { id } = newCompilation({ title: "Rude", format: "16x9", clipIds: ids });
        writeFileSync(
            transcriptPathFor(clip.movie),
            SafeJSON.stringify({ segments: [{ start: 0.2, end: 2, text: "What the fuck was that." }] })
        );
        expect((await videoPost(id)).made.text).toContain("What the fuck was that");
        expect((await videoPost(id, "every-app")).made.text).not.toContain("fuck");
        await changeCompilation(id, { op: "audience", audience: "every-app" });
        expect((await videoPost(id)).made.text).toContain("What the f••• was that");
        await changeCompilation(id, { op: "post", post: { title: "Fuck it", text: "" } });
        expect((await videoPost(id)).title).toBe("Fuck it");
    });

    test("three pictures to choose from, each 1280x720 and small enough, and every part can be changed", async () => {
        const { id } = newCompilation({ title: "Pictures", format: "16x9", clipIds: ids });
        const { entries } = readCompilation(id);
        const ofEntry = new Map([[entries[1].id, "Of the second clip"]]);
        const three = proposals(readCompilation(id), { title: "One two three four five six seven", ofEntry });
        expect(three[1].text).toBe(
            three[1].entry === entries[1].id ? "Of the second clip" : "One two three four five six"
        );
        expect(three.map(({ look }) => look)).toEqual(["split", "banner", "burst"]);
        expect(three[0].text).toBe("One two three four five six");

        for (const choice of three) {
            const { path } = await thumbnailPicture(id, choice);
            const picture = await loadImage(path);
            expect([picture.width, picture.height]).toEqual([1280, 720]);
            expect(statSync(path).size).toBeLessThan(2_000_000);
        }

        const first = await thumbnailPicture(id, three[0]);
        const other = await thumbnailPicture(id, { ...three[0], color: "#7C5CFF" });
        expect(other.path).not.toBe(first.path);
        expect(existsSync(first.path)).toBe(true);
    });
});

describe("a title of one long word", () => {
    test("is cut to the limit of a title", () => {
        const long = "a".repeat(140);
        const post = writePost({ title: long, language: "en" }, [], "");
        expect(post.titles[0]).toHaveLength(100);
    });
});
