import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { setScript } from "./script";
import { newVideo, readSeries, readVideo, saveSeries } from "./store";

describe("pictures that a service makes", () => {
    let home = "";

    beforeEach(async () => {
        home = mkdtempSync(join(tmpdir(), "clips-makers-"));
        env.testing.set("GENESIS_TOOLS_HOME", home);
    });

    afterEach(() => {
        env.testing.unset("GENESIS_TOOLS_HOME");
        rmSync(home, { recursive: true, force: true });
    });

    const made = {
        id: "s1",
        say: "A cloud is heavy.",
        sayAs: null,
        claims: [],
        spoken: null,
        picked: {},
        shots: [
            { id: "a", fromWord: 0, see: { from: "made" as const, words: "a cloud", cast: [], move: "in" as const } },
        ],
    };
    const put = (videoId: string) =>
        setScript({ videoId, revision: readVideo(videoId).revision, change: { scenes: [made] } });

    test("a kind of video that takes none refuses a new made shot, and one that takes them keeps it", async () => {
        const science = readSeries("science");
        saveSeries({ ...science, id: "no-made", rules: { ...science.rules, madePictures: "never" } });
        await newVideo({ series: "no-made", question: "Why?", id: "a" });
        await newVideo({ series: "science", question: "Why?", id: "b" });

        await expect(put("a")).rejects.toThrow("takes no made pictures");
        expect((await put("b")).scenes[0]?.shots[0]?.see.from).toBe("made");
    });

    test("a maker that is not in the list is refused, and nobody is a choice", async () => {
        await newVideo({ series: "science", question: "Why?", id: "c" });
        const change = (makers: { picture: string | null }) =>
            setScript({ videoId: "c", revision: readVideo("c").revision, change: { makers } });

        await expect(change({ picture: "nobody/none/none" })).rejects.toThrow("not there any more");
        expect((await change({ picture: null })).series.makers.picture).toBeNull();
    });
});
