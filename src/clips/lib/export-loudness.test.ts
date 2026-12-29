import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { evenSound, gainFor, whyKept } from "./export-loudness";
import { movieLoudness, savedLevels, soundLevels } from "./loudness";
import { exportLoudness, setExportLoudness } from "./settings";

const dir = mkdtempSync(join(tmpdir(), "clips-loud-"));
const signal = new AbortController().signal;
const madeAt = (name: string) => join(dir, name);
const hashOf = (path: string) => Bun.hash(readFileSync(path));

/** A calm voice, then a shout 20 dB above it, as a movie of 6 s. */
async function movieWith(name: string, calmDb: number): Promise<string> {
    const path = madeAt(name);
    await runVideoCommand({
        command: [
            ..."ffmpeg -v error -nostdin -y -f lavfi -i color=gray:s=64x112:r=10:d=6".split(" "),
            ..."-f lavfi -i sine=440:d=6:r=48000 -af".split(" "),
            // The made tone stands at -18 dB.
            `volume=${calmDb + 18}dB,volume='if(gte(t,4),10,1)':eval=frame`,
            ..."-c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -b:a 192k -shortest".split(" "),
            path,
        ],
        signal,
    });
    return path;
}

let quiet = "";

beforeAll(async () => {
    if (!Bun.which("ffmpeg")) {
        return;
    }

    quiet = await movieWith("quiet.mp4", -44);
});
afterAll(async () => {
    await setExportLoudness("apps");
});

const levelsOf = async (path: string) => {
    const levels = await soundLevels({ path, windowSec: 1, signal });
    return { calm: levels[1], shout: levels[4] };
};

describe.skipIf(!Bun.which("ffmpeg"))("the loudness of an export", () => {
    it("is one gain: a quiet clip gets louder, and the calm before a shout stays as far below it", async () => {
        const movie = madeAt("evened.mp4");
        copyFileSync(quiet, movie);
        const before = await levelsOf(movie);
        const sound = await evenSound({ movie, kept: null, signal });
        const after = await levelsOf(movie);
        const gain = gainFor(sound.from ?? 0);
        expect(gain).toBeGreaterThan(6);
        expect(sound).toEqual({ from: expect.any(Number), to: expect.any(Number) });
        expect(after.calm - before.calm).toBeCloseTo(gain, 0);
        expect(after.shout - after.calm).toBeCloseTo(before.shout - before.calm, 0);
        expect((await movieLoudness(movie, signal))?.peakDb).toBeLessThanOrEqual(-1);
        expect(readdirSync(dir).filter((name) => name.includes(".sound"))).toEqual([]);
    });

    it("holds the peaks when the gain would push them over the edge", async () => {
        const movie = await movieWith("peaks.mp4", -21);
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -i".split(" "),
                movie,
                ..."-c:v copy -af asetnsamples=480,volume='if(between(t,4,4.02),1,0.1)':eval=frame -c:a aac".split(" "),
                madeAt("peaky.mp4"),
            ],
            signal,
        });
        const { from, to } = await evenSound({ movie: madeAt("peaky.mp4"), kept: null, signal });
        expect(to).toBeGreaterThan((from ?? 0) + 2);
        expect((await movieLoudness(madeAt("peaky.mp4"), signal))?.peakDb).toBeLessThanOrEqual(-1);
    });

    it("leaves a video of the Studio and a clip with the setting as-is untouched, and says why", async () => {
        const studio = { origin: { kind: "studio" as const, video: "v-1" } };
        const file = { origin: null };
        expect([whyKept(file, "apps"), whyKept(file, "as-is")]).toEqual([null, expect.stringContaining("set to stay")]);
        const before = hashOf(quiet);
        const { from, to, note } = await evenSound({ movie: quiet, kept: whyKept(studio, "apps"), signal });
        expect(to).toBe(from);
        expect(note).toContain("Studio");
        expect(hashOf(quiet)).toBe(before);
    });

    it("never loses an export: a file that ffmpeg cannot read stays, and the answer says so", async () => {
        const broken = madeAt("broken.mp4");
        writeFileSync(broken, "movie");
        const { to, note } = await evenSound({ movie: broken, kept: null, signal });
        expect(to).toBeNull();
        expect(note).toContain("as it was rendered, because the step for it failed");
        expect(readFileSync(broken, "utf8")).toBe("movie");
    });

    it("is on until somebody says otherwise", async () => {
        expect(await exportLoudness()).toBe("apps");
        await setExportLoudness("as-is");
        expect(await exportLoudness()).toBe("as-is");
    });
});

describe("a movie whose name has no extension", () => {
    it("is never removed by the step that evens its sound", async () => {
        const movie = madeAt("render");
        writeFileSync(movie, "movie");
        const { note } = await evenSound({ movie, kept: null, signal });
        expect(note).toContain("the step for it failed");
        expect(readFileSync(movie, "utf8")).toBe("movie");
    });
});

describe("a file beside the movie with the name of a scratch file", () => {
    it("is neither written over nor removed", async () => {
        const movie = madeAt("beside.mp4");
        const mine = madeAt("beside.sound.mp4");
        writeFileSync(movie, "movie");
        writeFileSync(mine, "mine");
        await evenSound({ movie, kept: null, signal });
        expect(readFileSync(mine, "utf8")).toBe("mine");
    });
});

describe.skipIf(!Bun.which("ffmpeg"))("a movie without sound", () => {
    it("has no levels", async () => {
        const movie = madeAt("mute.mp4");
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -f lavfi -i color=gray:s=64x64:r=10:d=1".split(" "),
                ..."-c:v libx264 -preset ultrafast -pix_fmt yuv420p".split(" "),
                movie,
            ],
            signal,
        });
        expect(await soundLevels({ path: movie, windowSec: 1, signal })).toEqual([]);
    });
});

describe("the saved levels of a recording", () => {
    const saved = (name: string, fromSec: number, seconds: number) => {
        const cache = mkdtempSync(join(dir, "levels-"));
        const db = Array.from({ length: seconds }, (_, index) => -index);
        writeFileSync(join(cache, name), SafeJSON.stringify({ version: 1, fromSec, db }, { strict: true }));
        return cache;
    };

    it("are found again for a range with fractions", () => {
        const cache = saved("loudness-0.5-10.5.json", 0.5, 10);
        expect(savedLevels(cache, 0.5, 10.5)?.db).toHaveLength(10);
    });

    it("do not answer for seconds that the file does not hold, but do for its own range", () => {
        const cache = saved("loudness-0-120.json", 0, 90);
        expect(savedLevels(cache, 100, 110)).toBeNull();
        expect(savedLevels(cache, 0, 120)?.db).toHaveLength(90);
        expect(savedLevels(cache, 10, 20)?.db).toHaveLength(10);
    });
});
