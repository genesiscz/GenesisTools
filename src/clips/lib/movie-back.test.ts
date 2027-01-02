import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { env } from "@genesiscz/utils/env";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type Clip, changeClip, readClip, saveClip } from "./clip";
import { makeCover, readCover } from "./cover";
import type { makeCutout } from "./cutout-scan";
import { readSavedFacts, saveFacts } from "./facts";
import { placeOf } from "./longer-movie";
import { soundLevels } from "./loudness";
import {
    type FetchMovie,
    findMovie,
    loadMovieAgain,
    movieLost,
    movieMissing,
    readLost,
    siteStillHas,
} from "./movie-back";
import { clipDir } from "./paths";
import { noteRecording } from "./recording";
import { scanMovie } from "./scan";
import { SENSORS, type Sensor } from "./sensors";
import { levelsOf, levelsPathFor, savedLevels } from "./trim-levels";
import { samplesOf } from "./word-sound";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
const dir = mkdtempSync(join(tmpdir(), "clips-back-"));
const long = join(dir, "long.mp4");
const short = join(dir, "short.mp4");
const heard = join(dir, "heard.mp4");
const holed = join(dir, "holed.mp4");
const still = join(dir, "still.mp4");
const night = join(dir, "night.mp4");
const cutOfNight = join(dir, "cut.mp4");
const RECORDING = "https://www.twitch.tv/videos/1000001";

const withMovie = test.skipIf(!Bun.which("ffmpeg"));

beforeAll(async () => {
    if (!Bun.which("ffmpeg")) {
        return;
    }

    for (const [path, seconds] of [
        [long, 3],
        [short, 1],
    ] as const) {
        const source = `color=gray:s=64x36:r=10:d=${seconds}`;
        await runVideoCommand({
            command: ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-c:v", "libx264", "-y", path],
            signal: new AbortController().signal,
        });
    }

    const ffmpeg = (...args: string[]) => runVideoCommand({ command: ["ffmpeg", "-v", "error", ...args] });
    const picture = ["-f", "lavfi", "-i", "color=gray:s=64x36:r=30:d=3", "-f", "lavfi", "-i", "sine=1000:d=3:r=48000"];
    await ffmpeg(...picture, "-c:v", "libx264", "-g", "1", "-c:a", "aac", "-y", heard);
    // A loader that loses a second leaves its packets out, and the ones behind it keep their times.
    const second = "noise=drop='between(pts*tb,1,2)'";
    await ffmpeg("-i", heard, "-c", "copy", "-bsf:v", second, "-bsf:a", second, "-y", holed);
    await ffmpeg("-i", heard, "-c", "copy", "-bsf:v", second, "-y", still);
    // Beeps with other pauses between them, as nobody speaks twice in the same rhythm.
    const beeps = "aevalsrc='0.5*sin(2*PI*600*t)*gt(sin(t*t*0.9)+sin(t*2.3),0.3)':d=16:s=48000";
    const quiet = ["-f", "lavfi", "-i", "color=gray:s=64x36:r=30:d=16", "-f", "lavfi", "-i", beeps];
    await ffmpeg(...quiet, "-c:v", "libx264", "-g", "1", "-c:a", "aac", "-y", night);
    await ffmpeg("-ss", "3", "-i", night, "-t", "10", "-c:v", "libx264", "-g", "1", "-c:a", "aac", "-y", cutOfNight);
    const two = "noise=drop='between(pts*tb,4,6)'";
    await ffmpeg("-i", cutOfNight, "-c", "copy", "-bsf:v", two, "-bsf:a", two, "-y", `${cutOfNight}.holed.mp4`);
});

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(dir, "home-")));
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(dir, { recursive: true, force: true });
});

/** A clip of three seconds whose movie somebody moved away. */
function goneClip(source: Partial<Clip["source"]>): Clip {
    const id = "alice-1";
    mkdirSync(clipDir(id), { recursive: true });
    return saveClip({
        ...{ version: 1, id, title: "Night", streamer: "alice", language: null, movie: join(clipDir(id), "movie.mp4") },
        ...{ durationSec: 3, candidateId: null, createdAt: new Date().toISOString() },
        source: { site: "file", url: null, fromSec: 0, toSec: 3, chat: null, ...source },
    });
}

describe("what a site says before the clean-up removes a movie", () => {
    const now = new Date();
    const later = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
    const vod = (expiresAt: string | null) => ({
        provider: "twitch" as const,
        id: "1000001",
        streamId: "1",
        title: "Night",
        channel: "alice",
        startedAt: now.toISOString(),
        durationSec: 3600,
        live: false,
        access: "public",
        pageUrl: RECORDING,
        expiresAt,
    });
    const recorded = () => {
        noteRecording({
            id: "twitch-1000001",
            site: "twitch",
            url: RECORDING,
            title: "Night",
            goesAt: { at: later(60), sure: true },
        });
        return goneClip({ site: "twitch", url: RECORDING });
    };

    test("only a positive answer about the recording counts", async () => {
        const clip = recorded();
        const asked = spyOn(CLIP_PROVIDERS.twitch, "fetchVod").mockRejectedValue(new Error("no network"));
        const refusal = spyOn(CLIP_PROVIDERS.twitch, "refusal").mockResolvedValue(null);

        try {
            expect(await siteStillHas(clip, { now })).toBe(false);
            asked.mockResolvedValue(vod(later(60)));
            expect(await siteStillHas(clip, { now })).toBe(true);
            asked.mockResolvedValue(vod(later(3)));
            expect(await siteStillHas(clip, { now })).toBe(false);
            asked.mockResolvedValue(vod(null));
            refusal.mockResolvedValue("Only subscribers may watch it.");
            expect(await siteStillHas(clip, { now })).toBe(false);
        } finally {
            asked.mockRestore();
            refusal.mockRestore();
        }
    });

    test("a YouTube video that gives no answer is not there", async () => {
        const clip = goneClip({ site: "youtube", url: "https://www.youtube.com/watch?v=abcdefghijk" });
        const silent = async () => {
            throw new Error("Video unavailable");
        };

        expect(await siteStillHas(clip, { now, youtube: silent })).toBe(false);
        expect(await siteStillHas(clip, { now, youtube: async () => undefined })).toBe(true);
    });
});

describe("a clip whose movie is gone", () => {
    withMovie("the file that a person finds takes its place as a copy, with the time of the old one", async () => {
        const clip = goneClip({});
        expect(movieMissing(clip)).toEqual({
            state: "movie-gone",
            path: clip.movie,
            canLoad: false,
            whyNot: "It came from a file on this Mac, so no site has it.",
        });
        utimesSync(long, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

        await expect(findMovie(clip.id, short)).rejects.toThrow("so it is another one");
        await expect(findMovie(clip.id, join(dir, "nothing.mp4"))).rejects.toThrow("There is no such file");
        expect(readdirSync(clipDir(clip.id))).toEqual(["clip.json"]);

        await findMovie(clip.id, long);
        expect(movieMissing(readClip(clip.id))).toBeNull();
        expect(statSync(clip.movie).mtimeMs).toBe(1_700_000_000_000);
        expect(existsSync(long)).toBe(true);
    });

    withMovie("it is loaded again from its recording, and nothing half stays when that fails", async () => {
        const clip = goneClip({ site: "twitch", url: RECORDING });
        expect(movieMissing(clip)).toMatchObject({ canLoad: true, whyNot: null });
        const gone = async () => {
            throw new Error("HTTP 404 for https://example.com/a.ts");
        };
        await expect(loadMovieAgain(clip.id, { fetch: gone })).rejects.toThrow("The site has it no more");
        expect(readdirSync(clipDir(clip.id))).toEqual(["clip.json"]);

        await loadMovieAgain(clip.id, {
            fetch: async (_clip, options) => {
                const path = join(options.dir, "part.mp4");
                copyFileSync(long, path);
                return path;
            },
        });
        expect(readdirSync(clipDir(clip.id)).sort()).toEqual(["clip.json", "movie.mp4"]);
    });

    withMovie("the app says why it cannot be loaded, also for an address that is none", async () => {
        const seen = { site: "twitch", url: RECORDING, title: "Night", id: "twitch-1000001" };
        noteRecording({ ...seen, goneAt: new Date().toISOString() });
        const clip = goneClip({ site: "twitch", url: RECORDING });
        expect(movieMissing(clip)?.whyNot).toBe("The site has its recording no more.");
        await expect(loadMovieAgain(clip.id)).rejects.toThrow("The site has its recording no more.");
        const strange = goneClip({ site: "twitch", url: "https://www.twitch.tv/videos/" });
        expect(movieMissing(strange)).toMatchObject({ canLoad: false, whyNot: expect.any(String) });
    });
});

describe("a clip whose movie lost a part when it was loaded", () => {
    const clipOf = (movie: string, source: Partial<Clip["source"]>) => {
        const clip = goneClip(source);
        copyFileSync(movie, clip.movie);
        return clip;
    };
    const giving = (movie: string) => async (_clip: Clip, options: { dir: string }) => {
        const path = join(options.dir, "part.mp4");
        copyFileSync(movie, path);
        return path;
    };

    withMovie(
        "everything that listens hears silence there, and the seconds behind it stay where they are",
        async () => {
            const [levels, samples] = [await soundLevels({ path: holed, windowSec: 0.5 }), await samplesOf(holed)];
            const rate = samples.length / 3;
            const loudest = (from: number, to: number) =>
                samples.subarray(from * rate, to * rate).reduce((most, value) => Math.max(most, Math.abs(value)), 0);

            expect(levels.map((db) => db > -40)).toEqual([true, true, false, false, true, true]);
            expect([loudest(0.1, 0.9), loudest(1.1, 1.9), loudest(2.1, 2.9)].map((most) => most > 0.05)).toEqual([
                ...[true, false, true],
            ]);
            expect(await soundLevels({ path: heard, windowSec: 0.5 })).toHaveLength(6);
        }
    );

    withMovie("it says so, and the levels of before are heard again", async () => {
        const clip = clipOf(holed, { site: "twitch", url: RECORDING });
        await Bun.write(
            levelsPathFor(clip.movie),
            `{"version":1,"bytes":${statSync(holed).size},"stepSec":0.1,"db":[-20,-20]}`
        );
        expect(movieLost(clip)).toBeNull();
        expect(savedLevels(clip.movie)?.db).toHaveLength(2);

        const lost = await readLost(clip);
        expect(lost).toMatchObject({ holes: 1, canLoad: true, whyNot: null });
        expect(lost?.say).toMatch(/^This file has a hole, 1\.[01] s are missing\. Load it again\.$/);
        expect(savedLevels(clip.movie)).toBeUndefined();
        expect((await levelsOf(clip.movie)).db).toHaveLength(30);
        expect(savedLevels(clip.movie)?.db).toHaveLength(30);
    });

    withMovie("it is loaded again, and a movie that lacks as much never takes its place", async () => {
        const clip = clipOf(holed, { site: "twitch", url: RECORDING });
        await expect(loadMovieAgain(clip.id, { fetch: giving(holed) })).rejects.toThrow("so the old file stays");
        expect(statSync(clip.movie).size).toBe(statSync(holed).size);

        saveFacts({
            ...{ version: 1, movie: clip.movie, durationSec: 3, sensors: [{ id: "sound", version: 1 }] },
            facts: [{ kind: "sound", fromSec: 1, toSec: 2, label: "laugh", score: 0.9 }],
        });
        await loadMovieAgain(clip.id, { fetch: giving(heard) });
        expect(statSync(clip.movie).size).toBe(statSync(heard).size);
        expect(movieLost(clip)).toBeNull();
        expect(savedLevels(clip.movie)?.db).toHaveLength(30);
        // Another stamp than the one of a whole movie: the next scan listens again, and nothing is lost until then.
        expect(readSavedFacts(clip.movie)?.sensors).toEqual([{ id: "sound", version: 1, input: "holes" }]);
        expect(readSavedFacts(clip.movie)?.facts).toHaveLength(1);
    });

    withMovie("a clip that he made longer while its movie loaded keeps the longer movie", async () => {
        const clip = clipOf(holed, { site: "twitch", url: RECORDING });
        const meanwhile: FetchMovie = async (asked, options) => {
            const path = await giving(heard)(asked, options);
            // The longer movie has a hole too.
            copyFileSync(`${cutOfNight}.holed.mp4`, clip.movie);
            changeClip(clip.id, () => ({ durationSec: 10 }));
            return path;
        };

        await expect(loadMovieAgain(clip.id, { fetch: meanwhile })).rejects.toThrow("your newer movie stays");
        expect(statSync(clip.movie).size).toBe(statSync(`${cutOfNight}.holed.mp4`).size);
        expect(readdirSync(clipDir(clip.id)).filter((name) => name.startsWith("."))).toEqual([]);
    });

    withMovie("a scan that ends after the clip got longer keeps nothing of what it found", async () => {
        const clip = clipOf(heard, { site: "file" });
        const all = SENSORS as Sensor[];
        const real = all.splice(0, all.length, {
            id: "grows",
            version: 1,
            needs: "movie",
            kinds: ["sound"],
            run: async () => {
                copyFileSync(night, clip.movie);
                return [{ kind: "sound", fromSec: 1, toSec: 2, label: "laugh", score: 0.9 }];
            },
        } as unknown as Sensor);

        try {
            await expect(scanMovie({ movie: clip.movie })).rejects.toThrow("got longer while it was looked at");
            expect(readSavedFacts(clip.movie)).toBeUndefined();
        } finally {
            all.splice(0, all.length, ...real);
        }
    });

    withMovie("a card that is drawn while the clip gets longer is not saved", async () => {
        const clip = clipOf(heard, { site: "file" });
        saveFacts({ version: 1, movie: clip.movie, durationSec: 3, sensors: [], facts: [] });
        const cut: typeof makeCutout = async () => {
            copyFileSync(night, clip.movie);
            const nobody = {
                verdict: "none" as const,
                reasons: [],
                path: null,
                atSec: 1,
                head: null,
                quality: null,
                method: null,
            };
            return nobody;
        };

        await expect(makeCover(clip.movie, { maxLoad: 100 }, cut)).rejects.toThrow("got longer while its card");
        expect(readCover(clip.movie)).toBeUndefined();
    });

    withMovie(
        "the new movie is cut where the old one is heard in it, also when the clock of the site is a second off",
        async () => {
            const clip = { ...clipOf(`${cutOfNight}.holed.mp4`, { fromSec: 100, toSec: 110 }), durationSec: 10 };
            const place = await placeOf(clip, { path: night, fromSec: 98, isAll: true, reachSec: 12 });
            expect(place?.sure).toBe(true);
            expect(place?.offsetSec).toBeCloseTo(3, 1);
        }
    );

    withMovie("a file from this Mac with a picture that stands still lost nothing", async () => {
        expect(await readLost(clipOf(still, { site: "file" }))).toBeNull();
        expect(await readLost(clipOf(still, { site: "twitch", url: RECORDING }))).toMatchObject({ holes: 1 });
        expect((await readLost(clipOf(holed, { site: "file" })))?.say).toEndWith("so no site has it.");
    });
});
