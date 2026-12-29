import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { type FrameNumbers, PictureTrack } from "../signals/picture-track";
import type { SignalInput, SignalSpan } from "../signals/types";
import { gameEventUse, gamePacks, gameSignals, packOfCategory } from "./index";
import { gameWordReader } from "./said";

const home = mkdtempSync(join(tmpdir(), "games-"));
const before = process.env.GENESIS_TOOLS_HOME;
process.env.GENESIS_TOOLS_HOME = home;

afterAll(() => {
    process.env.GENESIS_TOOLS_HOME = before;
    rmSync(home, { recursive: true, force: true });
});

/** What a zone showed every ten seconds, read by the signal with this id. */
function read(id: string, lines: string[][], chapters: Parameters<typeof gameSignals>[0] = null): SignalSpan[] {
    const signal = gameSignals(chapters).find((item) => item.id === id);
    const zone = signal?.zones[0]?.id ?? "";
    const frames: FrameNumbers[] = lines.map((found, i) => ({ atSec: i * 10, faces: [], zones: { [zone]: found } }));
    const input: SignalInput = {
        durationSec: 600,
        tracks: null,
        picture: new PictureTrack({ frames, sparse: frames }),
        words: null,
        chat: null,
        viewers: null,
        of: () => [],
    };
    return signal?.measure(input) ?? [];
}

describe("the games", () => {
    test("each event has a signal of its own with a zone that exists", () => {
        const ids = gamePacks().flatMap((pack) => pack.signals.map((signal) => signal.id));

        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toContain("gta6-wasted");
        expect(ids).toContain("league-of-legends-pentakill");
    });

    test("is named by the category as the sites write it", () => {
        expect(packOfCategory("grand theft auto vi")?.id).toBe("gta6");
        expect(packOfCategory("Just Chatting")?.id).toBe("just-talking");
        expect(packOfCategory("Chess")).toBeNull();
    });

    test("reads the banner of the announcer in the language of the client", () => {
        expect(read("league-of-legends-triplekill", [["TRIPLE KILL!"]])).toHaveLength(1);
        expect(read("league-of-legends-triplekill", [["TROJZÁŘEZ!"]])).toHaveLength(1);
        expect(read("league-of-legends-doublekill", [["TRIPLE KILL!"]])).toHaveLength(0);
        expect(read("league-of-legends-ace", [["SURFACE"]])).toHaveLength(0);
    });

    test("reads the death screen of a role play server", () => {
        expect(read("gta6-failed", [["FaiLed"]])).toHaveLength(1);
        expect(read("gta6-died", [["DRE'QUAN DIED."]])).toHaveLength(1);
        expect(read("gta6-died", [["he died"]])).toHaveLength(0);
        expect(read("gta6-failed", [["the upload failed again"]])).toHaveLength(0);
    });

    test("reads a banner every two seconds, and only where the game is known to be on", () => {
        const zoneOf = (chapters: Parameters<typeof gameSignals>[0]) =>
            gameSignals(chapters).find((signal) => signal.id === "league-of-legends-pentakill")?.zones[0];

        expect(zoneOf([{ category: "League of Legends", fromSec: 0, toSec: 60 }])?.everySec).toBe(2);
        expect(zoneOf(null)?.everySec).toBeUndefined();
    });

    test("reads the middle of GTA often only beside his reactions", () => {
        const zoneOf = (chapters: Parameters<typeof gameSignals>[0]) =>
            gameSignals(chapters).find((signal) => signal.id === "gta6-wasted")?.zones[0];

        expect(zoneOf([{ category: "Grand Theft Auto VI", fromSec: 0, toSec: 60 }])).toMatchObject({
            everySec: 2,
            beside: "reactions",
        });
        expect(zoneOf(null)?.beside).toBeUndefined();
    });

    test("counts an event only while its game was on", () => {
        const chapters = [
            { category: "Just Chatting", fromSec: 0, toSec: 15 },
            { category: "Grand Theft Auto VI", fromSec: 15, toSec: 600 },
        ];
        const lines = [["wasted"], [], [], ["wasted"]];

        expect(read("gta6-wasted", lines, chapters).map((span) => span.peakSec)).toEqual([30]);
        expect(gameSignals(chapters).some((signal) => signal.id.startsWith("league-of-legends"))).toBe(false);
    });

    test("takes what a person changed", () => {
        mkdirSync(join(home, ".genesis-tools", "clips", "games"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "clips", "games", "gta6.json"),
            SafeJSON.stringify({ events: [{ id: "wasted", leadSec: 40 }] })
        );

        expect(gameEventUse("gta6-wasted")?.leadSec).toBe(40);
        expect(gameEventUse("gta6-busted")?.leadSec).toBe(20);
    });
});

describe("the own data of a game", () => {
    const own = join(home, ".genesis-tools", "clips", "games", "gta6.json");
    const write = (text: string) => {
        mkdirSync(join(home, ".genesis-tools", "clips", "games"), { recursive: true });
        writeFileSync(own, text);
    };
    const wasted = () =>
        gamePacks()
            .find((pack) => pack.id === "gta6")
            ?.data.events.find(({ id }) => id === "wasted");

    test("changes only what it names", () => {
        rmSync(own, { force: true });
        const before = wasted();
        write(SafeJSON.stringify({ events: [{ id: "wasted", score: 0.9 }] }));

        expect(wasted()).toEqual({ ...before, score: 0.9 } as ReturnType<typeof wasted>);
    });

    test("of another shape, or no JSON at all, leaves every game as it was", () => {
        for (const text of [SafeJSON.stringify({ events: "invalid" }), "{ nonsense"]) {
            write(text);

            expect(wasted()?.score).toBeGreaterThan(0);
            expect(gamePacks()).toHaveLength(3);
        }

        rmSync(own);
    });
});

describe("how something ended", () => {
    test("is said by an ending, and not by what goes on", () => {
        const isOver = gameWordReader();

        expect(["VICTORY", "You have been slain"].map(isOver)).toEqual([true, true]);
        expect(["Ashe is unstoppable", "PENTAKILL"].map(isOver)).toEqual([false, false]);
    });
});
