import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { Command } from "commander";
import { registerMeasureCommand } from "../../commands/measure";
import { KnownSoundSignal } from "../signals/blocks/known-sound";
import { ZoneLookSignal } from "../signals/blocks/zone-look";
import { firstNumber, ZoneNumberSignal } from "../signals/blocks/zone-number";
import { ZoneTextSignal } from "../signals/blocks/zone-text";
import type { FrameNumbers } from "../signals/picture-track";
import type { Track } from "../signals/tracks";
import { ClipSignal, type ScreenZone } from "../signals/types";
import { learnSound } from "./learn-sound";
import { computeSignals, type MeasureDeps, measureRecording } from "./measure";
import type { NativeMeasureInput, printOfSound } from "./native-measure";
import { reactionSegments } from "./reactions";
import type { Recording, Rendition } from "./recording";
import { loadParts, type Parts, type Segment } from "./segments";
import { measureDir, readPieces } from "./store";
import { atTheirPlace, SheetLayout } from "./text-sheets";

const words = { noun: "end", phrase: "he dies", none: "he never dies" };
const box = { x: 0.4, y: 0.4, width: 0.2, height: 0.2 };
const LENGTH_SEC = 600;

class Wasted extends ZoneTextSignal {
    readonly id = "game-wasted";
    readonly title = "Deaths";
    readonly words = words;
    readonly zone: ScreenZone = { id: "middle", box, reads: "text" };
    readonly texts = [{ text: "WASTED", score: 0.7, say: "WASTED: he died" }];
}

/** Stands for three seconds, and the game is played from 300 to 500 s. */
class Slain extends ZoneTextSignal {
    readonly id = "game-slain";
    readonly title = "Kills";
    readonly words = words;
    readonly zone: ScreenZone = {
        id: "banner",
        box: { x: 0.25, y: 0.05, width: 0.5, height: 0.2 },
        reads: "text",
        everySec: 2,
        during: [{ fromSec: 300, toSec: 500 }],
    };
    readonly texts = [{ text: "ENEMY SLAIN", score: 0.4, say: "he killed somebody" }];
}

class SlainBesideHim extends Slain {
    override readonly zone = { ...new Slain().zone, during: undefined, beside: "reactions" as const };
}

/** Three shouts; the weakest comes last, and a tenth of the recording has room for two. */
class Shouts extends ClipSignal {
    readonly id = "shout";
    readonly title = "Shouts";
    readonly group = "voice";
    readonly reason = "shout";
    readonly needs = [] as const;
    readonly words = words;
    override readonly weight = 3;

    measure() {
        return [
            { peakSec: 360, score: 0.9 },
            { peakSec: 105, score: 0.6 },
            { peakSec: 500, score: 0.3 },
        ].map(({ peakSec, score }) => ({
            ...{ fromSec: peakSec, toSec: peakSec + 1, peakSec, score, sure: 0.8, say: "somebody shouts" },
        }));
    }
}

class Money extends ZoneNumberSignal {
    readonly id = "game-money";
    readonly title = "Money";
    readonly words = words;
    readonly zone: ScreenZone = { id: "money", box, reads: "text" };

    override parse(lines: readonly string[]) {
        return firstNumber(lines[0] ?? "");
    }

    jump(before: number, after: number) {
        return { score: 0.8, say: `${before} to ${after}` };
    }
}

class Grey extends ZoneLookSignal {
    readonly id = "game-grey";
    readonly title = "Grey picture";
    readonly words = words;
    readonly zone: ScreenZone = { id: "all", box, reads: "look" };
    readonly look = { color: { most: 3 } };
    readonly lastingSec = { least: 2, most: 20 };

    say(lengthSec: number) {
        return `grey for ${lengthSec} s`;
    }
}

class Horn extends KnownSoundSignal {
    readonly id = "game-horn";
    readonly title = "Horn";
    readonly words = words;
    readonly rules = [{ sound: { id: "horn", print: "" }, score: 0.9, say: "the horn of a win" }];
}

/** What the made-up game writes at a second of the recording. */
const LINES: Record<string, (atSec: number) => string[]> = {
    middle: (atSec) => (atSec >= 200 && atSec < 220 ? ["WASTED"] : []),
    money: (atSec) => (atSec < 400 ? ["$46,809"] : ["$1,209"]),
    banner: (atSec) => ([102, 351, 364].some((sec) => atSec >= sec && atSec < sec + 3) ? ["ENEMY SLAIN"] : []),
};

const segments: Segment[] = Array.from({ length: LENGTH_SEC / 10 }, (_, index) => ({
    uri: `https://example.com/${index}.ts`,
    durationSec: 10,
    index,
    fromSec: index * 10,
})) as Segment[];

/** A recording without a file: its parts only say which seconds they hold, and the "app" below answers for them. */
function fakeRecording(id: string): Recording {
    const rendition: Rendition = {
        name: "480p",
        height: 480,
        segments,
        load: async ({ segments: own, headsOnly = false }): Promise<Parts> => ({
            headsOnly,
            fromSec: own[0].fromSec,
            toSec: own[own.length - 1].fromSec + 10,
            bytes: own.length * 1000,
            file: async (what) => `${what} ${own.map((segment) => segment.fromSec).join(",")}`,
            sheets: async ({ zones, everySec }) => {
                const layout = new SheetLayout(zones, { width: 854, height: 480 }, everySec);
                return {
                    movie: `sheets ${own.map((segment) => segment.fromSec).join(",")}`,
                    cells: layout.cells,
                    readings: (sheets) => atTheirPlace(layout, sheets, own),
                };
            },
            glance: async ({ zones }) =>
                zones.flatMap((zone): Track[] =>
                    ["light", "dark", "white", "color"].map((name) => ({
                        name: `zone.${zone.id}.${name}`,
                        fromSec: 0,
                        stepSec: 0.5,
                        values: Array.from({ length: own.length * 20 }, (_, i) => (i >= 100 && i < 110 ? 1 : 12)),
                    }))
                ),
        }),
    };
    return {
        id,
        url: "https://kick.com/streamer-a/videos/1",
        title: "streamer-a plays",
        channel: "streamer-a",
        durationSec: LENGTH_SEC,
        sound: async () => rendition,
        smallest: async () => rendition,
        picture: async () => rendition,
    };
}

/**
 * The sheets of one zone of 428x96: two moments beside each other, ten under each other, one every two seconds. The parts
 * stand one behind the other, also when minutes lie between them.
 */
function wordsOfSheets(starts: readonly number[]): FrameNumbers[] {
    const moments = starts.flatMap((fromSec) => [0, 2, 4, 6, 8].map((sec) => fromSec + sec));
    return Array.from({ length: Math.ceil(moments.length / 20) }, (_, sheet) => ({
        atSec: sheet * 40,
        faces: [],
        words: moments.slice(sheet * 20, (sheet + 1) * 20).flatMap((atSec, i) =>
            LINES.banner(atSec).map((text) => ({
                text,
                box: { x: (i % 2) / 2 + 0.1, y: Math.floor(i / 2) / 10 + 0.03, width: 0.3, height: 0.02 },
            }))
        ),
    }));
}

/** Answers exactly what it is asked for, as the app does: a zone that nobody names is not in its answer. */
function fakeNative(asked: NativeMeasureInput[]): MeasureDeps["native"] {
    return async (input) => {
        asked.push(input);

        if (input.watch?.measures.includes("sheet")) {
            const starts = input.movie.split(" ")[1].split(",").map(Number);
            return { tracks: [], frames: wordsOfSheets(starts), seconds: 1, failed: [] };
        }

        const starts = input.movie.split(" ")[1].split(",").map(Number);
        const frames = input.watch
            ? starts.map((atSec): FrameNumbers => {
                  const zones = input.watch?.zones ?? [];
                  return {
                      atSec: atSec - starts[0],
                      faces: [],
                      ...(zones.length > 0
                          ? { zones: Object.fromEntries(zones.map(({ id }) => [id, LINES[id](atSec)])) }
                          : {}),
                  };
              })
            : [];
        const known = (input.listen?.sounds ?? []).map(({ id }) => ({
            name: `known.${id}`,
            fromSec: 0,
            stepSec: 0.5,
            values: Array.from({ length: 1200 }, (_, i) => (i >= 600 && i < 603 ? 0.9 : 0.1)),
        }));
        const tracks = input.listen ? [{ name: "db", fromSec: 0, stepSec: 0.5, values: [-20, -20] }, ...known] : [];
        return { tracks, frames, seconds: 1, failed: [] };
    };
}

const run = async (id: string, signals: MeasureDeps["signals"]) => {
    const asked: NativeMeasureInput[] = [];
    const deps: MeasureDeps = { open: async () => fakeRecording(id), native: fakeNative(asked), signals };
    const result = await measureRecording({ url: "https://kick.com/streamer-a/videos/1", groups: ["game"] }, deps);
    return { asked, found: Object.fromEntries(result.signals.map((item) => [item.signal.id, item])) };
};

describe("a pass over a recording with the signals of a game", () => {
    test("reads the zones that the signals name, and finds what the game wrote there", async () => {
        const { asked, found } = await run("kick-pass-zones", [new Wasted(), new Money(), new Grey()]);
        const zones = asked.flatMap(({ watch }) => watch?.zones.map((zone) => zone.id) ?? []);
        expect(new Set(zones)).toEqual(new Set(["middle", "money"]));
        expect(found["game-wasted"]).toMatchObject({
            missing: null,
            spans: [{ fromSec: 200, say: "WASTED: he died" }],
        });
        expect(found["game-money"]).toMatchObject({ missing: null, spans: [{ peakSec: 400, say: "46809 to 1209" }] });
        expect(found["game-grey"]).toMatchObject({ missing: null, spans: [{ fromSec: 50, say: "grey for 5 s" }] });
    });

    test("listens for the sounds that the signals name", async () => {
        const { asked, found } = await run("kick-pass-horn", [new Horn()]);
        expect(asked.flatMap(({ listen }) => listen?.sounds.map((sound) => sound.id) ?? [])).toEqual(["horn"]);
        expect(found["game-horn"]).toMatchObject({
            missing: null,
            spans: [{ fromSec: 300, say: "the horn of a win" }],
        });
    });

    test("a sound and a zone that nobody asked for are missing and not quiet", async () => {
        await run("kick-pass-late", [new Money()]);
        const late = computeSignals(fakeRecording("kick-pass-late"), [new Horn(), new Wasted()]);
        expect(late.map((item) => item.missing)).toEqual([
            'nobody listened for the sound "horn"',
            'the place "middle" of the game was not read',
        ]);
    });

    test("a sound that a new pack brings is listened for in a recording that was read before", async () => {
        await run("kick-pass-new", [new Money()]);
        const { asked, found } = await run("kick-pass-new", [new Money(), new Horn()]);
        expect(asked.map(({ listen, watch }) => [Boolean(listen), Boolean(watch)])).toEqual([[true, false]]);
        expect(found["game-horn"].spans).toHaveLength(1);
    });

    test("the print of a sound is made from its place in the part that was loaded", async () => {
        const { sound, durationSec } = fakeRecording("kick-pass-learn");
        const asked: Array<Omit<Parameters<typeof printOfSound>[0], "movie">> = [];
        const learn = (fromSec: number, toSec: number) =>
            learnSound(
                { url: "https://kick.com/streamer-a/videos/1", id: "horn", fromSec, toSec },
                {
                    open: async () => ({ sound, durationSec }),
                    print: async ({ movie: _, ...rest }) => {
                        asked.push(rest);
                        return { id: rest.id, print: "AAAA" };
                    },
                }
            );

        expect(await learn(125, 126.5)).toEqual({ id: "horn", print: "AAAA" });
        // The part starts with the segment that holds the sound, at 120 s, and the app counts from there.
        expect(asked).toEqual([{ id: "horn", fromSec: 5, toSec: 6.5, signal: undefined }]);
        await expect(learn(125, 131)).rejects.toThrow("0.3 to 4 s long, and this is 6 s");
    });

    test("a text that stands for a moment is read every two seconds, only where the game is played", async () => {
        const { asked, found } = await run("kick-pass-brief", [new Slain(), new Money()]);
        const looks = asked.filter(({ watch }) => watch && !watch.measures.includes("sheet"));
        expect(looks.flatMap(({ watch }) => watch?.zones.map((zone) => zone.id) ?? [])).toEqual(["money"]);
        const starts = Array.from({ length: 20 }, (_, i) => 300 + i * 10);
        expect(asked.at(-1)?.movie).toBe(`sheets ${starts.join(",")}`);
        // Two kills that are 13 s apart are two, although the usual look every ten seconds would join them.
        expect(found["game-slain"].spans.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
            [352, 353],
            [364, 366],
        ]);
        expect((await run("kick-pass-brief", [new Slain(), new Money()])).asked).toEqual([]);
    });

    test("a text that means nothing without him is read only beside his strongest reactions", async () => {
        const { asked, found } = await run("kick-pass-reactions", [new SlainBesideHim(), new Shouts()]);
        // What lies between the two places is not loaded, and each reading still gets its own time.
        expect(asked.at(-1)?.movie).toBe("sheets 90,100,110,340,350,360");
        // The look every ten seconds goes on, because a death without a word from him is still one.
        expect(asked.some(({ watch }) => watch?.zones.some((zone) => zone.id === "banner"))).toBe(true);
        expect(found["game-slain"].spans.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
            [102, 104],
            [352, 353],
            [364, 366],
        ]);
        expect((await run("kick-pass-reactions", [new SlainBesideHim(), new Shouts()])).asked).toEqual([]);
        const played = [{ fromSec: 0, toSec: 300 }];
        const shouts = [{ signal: new Shouts(), missing: null, spans: new Shouts().measure() }];
        // A tenth of what was played, and no shout from the time after the game.
        expect(reactionSegments(shouts, played, segments).map(({ fromSec }) => fromSec)).toEqual([90, 100, 110]);
    });

    test("whole parts are looked at once in ten seconds, also in the search for his place", async () => {
        const whole = fakeRecording("kick-pass-whole");
        const picture = await whole.picture(480);
        const load: Rendition["load"] = async (input) => {
            const parts = await picture.load(input);
            return parts && { ...parts, headsOnly: false };
        };
        const asked: NativeMeasureInput[] = [];
        await measureRecording(
            { url: whole.url, groups: ["game"] },
            {
                open: async () => ({ ...whole, picture: async () => ({ ...picture, load }) }),
                native: fakeNative(asked),
                signals: [new Wasted()],
            }
        );
        expect(asked.flatMap(({ watch }) => (watch ? [watch.fps] : []))).toEqual([0.1, 0.1]);
    });

    test("a run that was killed goes on behind its last saved piece, and its loaded parts do not stay", async () => {
        const id = "kick-pass-killed";
        const left = join(measureDir(id), "parts", "left");
        const asked: NativeMeasureInput[] = [];
        const native = fakeNative(asked);
        const deps: MeasureDeps = {
            open: async () => fakeRecording(id),
            signals: [new Wasted()],
            native: async (input) => {
                if (input.watch?.zones.length) {
                    mkdirSync(left, { recursive: true });
                    writeFileSync(join(left, "part-0.ts"), "");
                    throw new Error("killed");
                }

                return native(input);
            },
        };
        const again = () => measureRecording({ url: "https://kick.com/streamer-a/videos/1", groups: ["game"] }, deps);

        await expect(again()).rejects.toThrow("killed");
        expect(asked.map(({ listen }) => Boolean(listen))).toEqual([true, false]);
        expect(existsSync(left)).toBe(true);

        const { asked: rest, found } = await run(id, [new Wasted()]);
        // Neither the sound nor the search for his place is read a second time.
        expect(rest.map(({ watch }) => watch?.zones.length)).toEqual([1]);
        expect(found["game-wasted"].spans).toHaveLength(1);
        expect(existsSync(left)).toBe(false);
    });

    test("a second run reads nothing again", async () => {
        await run("kick-pass-twice", [new Wasted()]);
        const { asked, found } = await run("kick-pass-twice", [new Wasted()]);
        expect(asked).toEqual([]);
        expect(found["game-wasted"].spans).toHaveLength(1);
    });
});

describe.skipIf(!Bun.which("ffmpeg"))("the sound of parts as the sites serve them", () => {
    const BASE = "https://clips.kick.com/made-up/";
    const LOST = 3;
    let dir: string;

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "clips-parts-"));

        for (const index of [0, 1, 2, 4]) {
            // Part 1 is as Twitch writes a muted one: the same ids, and another stream in the first place.
            const [first, second] = index === 1 ? ["0:v", "1:a"] : ["1:a", "0:v"];
            const idOf = (map: string) => (map === "0:v" ? "256" : "257");
            const run = Bun.spawnSync(
                [
                    ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=gray:s=32x18:r=10:d=1"],
                    ...["-f", "lavfi", "-i", "sine=440:d=1:r=48000", "-map", first, "-map", second],
                    ...["-streamid", `0:${idOf(first)}`, "-streamid", `1:${idOf(second)}`],
                    ...["-c:v", "mpeg2video", "-c:a", "aac", "-output_ts_offset", String(index)],
                    ...["-f", "mpegts", join(dir, `${index}.ts`)],
                ],
                { env: process.env }
            );
            expect(run.stderr.toString()).toBe("");
        }
    });

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("a part in another order is read, and a lost one is silence at its place", async () => {
        const answer = async (input: Parameters<typeof fetch>[0]) => {
            const path = join(dir, String(input).slice(BASE.length));
            return existsSync(path) ? new Response(Bun.file(path)) : new Response("gone", { status: 404 });
        };
        const site = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(answer, { preconnect: fetch.preconnect })
        );
        const parts = [0, 1, 2, LOST, 4].map((index) => ({
            uri: `${BASE}${index}.ts`,
            durationSec: 1,
            sequence: index,
            index,
            fromSec: index,
        }));

        try {
            const loaded = await loadParts({
                playlist: { provider: "kick", segments: parts, initUri: null, headBytes: 1000 },
                segments: parts,
                dir: join(dir, "work"),
            });
            const movie = await loaded?.file("sound");
            const raw = Bun.spawnSync(
                ["ffmpeg", "-v", "error", "-i", movie ?? "", "-ac", "1", "-ar", "8000", "-f", "f32le", "-"],
                { env: process.env }
            );
            const samples = new Float32Array(raw.stdout.buffer, raw.stdout.byteOffset, raw.stdout.length >> 2);
            const loudest = (sec: number) => Math.max(...samples.subarray((sec + 0.3) * 8000, (sec + 0.7) * 8000));

            expect(samples.length / 8000).toBeCloseTo(5, 0);
            expect([0, 1, 2, LOST, 4].map((sec) => loudest(sec) > 0.05)).toEqual([true, true, true, false, true]);
        } finally {
            site.mockRestore();
        }
    });
});

describe("saved pieces of an older version", () => {
    test("count as unread, whatever they lack", () => {
        const dir = mkdtempSync(join(tmpdir(), "pieces-"));
        writeFileSync(join(dir, "listen-0-10.json"), SafeJSON.stringify({ version: 0, fromSec: 0, toSec: 10 }));

        expect(readPieces(dir, "listen")).toEqual([]);
    });
});

describe("measure --learn-sound", () => {
    test("has no dry run", async () => {
        const program = new Command();
        registerMeasureCommand(program);
        const run = program.parseAsync(
            ["measure", "https://example.com/v", "--learn-sound", "x", "--from", "1", "--to", "2", "--dry-run"],
            { from: "user" }
        );
        await expect(run).rejects.toThrow("no --dry-run");
    });
});
