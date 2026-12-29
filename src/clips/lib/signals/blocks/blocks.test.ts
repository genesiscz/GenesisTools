import { describe, expect, test } from "bun:test";
import { type FrameNumbers, PictureTrack } from "../picture-track";
import { Tracks } from "../tracks";
import type { ScreenZone, SignalInput } from "../types";
import { KnownSoundSignal } from "./known-sound";
import { ZoneLookSignal } from "./zone-look";
import { firstNumber, steadyReadings, ZoneNumberSignal } from "./zone-number";
import { ZoneTextSignal } from "./zone-text";

const zone = (id: string, reads: ScreenZone["reads"]): ScreenZone => ({
    id,
    box: { x: 0.3, y: 0.4, width: 0.4, height: 0.2 },
    reads,
});
const words = { noun: "end", phrase: "he dies", none: "he never dies" };

/** A key frame every ten seconds with what stands in one zone. */
const frames = (id: string, lines: string[][]): FrameNumbers[] =>
    lines.map((read, i) => ({ atSec: i * 10, faces: [], zones: { [id]: read } }));

const input = (parts: Partial<SignalInput>): SignalInput => ({
    durationSec: 600,
    tracks: null,
    picture: null,
    words: null,
    chat: null,
    viewers: null,
    of: () => [],
    ...parts,
});

class Wasted extends ZoneTextSignal {
    readonly id = "game-wasted";
    readonly title = "Deaths";
    readonly words = words;
    readonly zone = zone("middle", "text");
    readonly texts = [
        { text: "WASTED", score: 0.7, say: "WASTED: he died" },
        { text: /^mission (\w+)/i, score: 0.6, say: (line: string) => line.toLowerCase() },
    ];
}

class GlobalRule extends ZoneTextSignal {
    readonly id = "game-global";
    readonly title = "Deaths";
    readonly words = words;
    readonly zone = zone("middle", "text");
    readonly texts = [{ text: /WASTED/g, score: 0.7, say: "he died" }];
}

class Money extends ZoneNumberSignal {
    readonly id = "game-money";
    readonly title = "Money";
    readonly words = words;
    readonly zone = zone("money", "text");

    override parse(lines: readonly string[]) {
        return firstNumber(lines.find((line) => line.startsWith("$")) ?? "");
    }

    jump(before: number, after: number) {
        return Math.abs(after - before) >= 10_000 ? { score: 0.8, say: `${before} to ${after}` } : null;
    }
}

describe("a text in a zone of the game", () => {
    test("is found again by a rule that remembers where its last match ended", () => {
        const picture = new PictureTrack({ frames: frames("middle", [["WASTED"]]) });
        const signal = new GlobalRule();
        expect(signal.measure(input({ picture }))).toHaveLength(1);
        expect(signal.measure(input({ picture }))).toHaveLength(1);
    });

    test("is one moment while it stands there, also when a letter is misread", () => {
        const picture = new PictureTrack({
            frames: frames("middle", [[], ["WASTEO"], ["W A S T E D"], [], [], ["Mission passed!"]]),
            sparse: [],
        });
        expect(new Wasted().measure(input({ picture }))).toEqual([
            { fromSec: 10, toSec: 20, peakSec: 10, score: 0.7, sure: 0.9, say: "WASTED: he died" },
            { fromSec: 50, toSec: 51, peakSec: 50, score: 0.6, sure: 0.9, say: "mission passed!" },
        ]);
    });

    test("a longer line that only holds similar letters is no hit", () => {
        const picture = new PictureTrack({ frames: frames("middle", [["wanted for the state"], ["was"]]), sparse: [] });
        expect(new Wasted().measure(input({ picture }))).toEqual([]);
    });
});

describe("a number that jumps", () => {
    test("reads money, thousands and scores", () => {
        expect(["$46,809.50", "1.234,5 Kč"].map(firstNumber)).toEqual([46809.5, 1234.5]);
        expect(["$46,809", "1.2k", "5/2/7", "12 500 Kč", "77 / 100", "no"].map(firstNumber)).toEqual([
            46809,
            1200,
            5,
            12500,
            77,
            null,
        ]);
    });

    test("one misread digit is no jump", () => {
        const values = [100, 100, 700, 100, 100, 900, 900].map((value, i) => ({ atSec: i, value }));
        expect(steadyReadings(values).map((item) => item.value)).toEqual([100, 100, 100, 100, 900, 900]);
    });

    test("a large change is a moment between the two readings, and the speed of the car is no money", () => {
        const lines = [["$46,809"], ["6 88"], ["$46,810"], ["$1,209"], ["$1,209"]];
        const picture = new PictureTrack({ frames: frames("money", lines), sparse: [] });
        expect(new Money().measure(input({ picture }))).toEqual([
            { fromSec: 20, toSec: 30, peakSec: 30, score: 0.8, sure: 0.8, say: "46810 to 1209" },
        ]);
    });
});

describe("the look of a zone and a known sound", () => {
    const column = (name: string, values: number[]) => ({ name, fromSec: 0, stepSec: 0.5, values });

    test("grey for some seconds is a death, grey for a minute is a menu", () => {
        class Grey extends ZoneLookSignal {
            readonly id = "game-grey";
            readonly title = "Grey picture";
            readonly words = words;
            readonly zone = zone("all", "look");
            readonly look = { color: { most: 3 } };
            readonly lastingSec = { least: 2, most: 20 };
            say = (lengthSec: number) => `grey for ${lengthSec} s`;
        }
        const color = [...Array(20).fill(12), ...Array(8).fill(1), ...Array(20).fill(12), ...Array(120).fill(1)];
        const tracks = new Tracks(100, [{ fromSec: 0, toSec: 100, tracks: [column("zone.all.color", color)] }]);
        expect(new Grey().measure(input({ tracks }))).toMatchObject([{ fromSec: 10, toSec: 14, say: "grey for 4 s" }]);
    });

    test("a sound that fits is a moment", () => {
        class Horn extends KnownSoundSignal {
            readonly id = "game-horn";
            readonly title = "Horn";
            readonly words = words;
            readonly rules = [{ sound: { id: "horn", print: "" }, score: 0.9, say: "the horn of a win" }];
        }
        const fit = [0.1, 0.2, 0.6, 0.9, 0.3, 0.1];
        const tracks = new Tracks(3, [{ fromSec: 0, toSec: 3, tracks: [column("known.horn", fit)] }]);
        expect(new Horn().measure(input({ tracks }))).toMatchObject([
            { fromSec: 1, toSec: 2, peakSec: 1.5, sure: 0.95 },
        ]);
    });
});
