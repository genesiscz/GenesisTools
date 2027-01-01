import { describe, expect, test } from "bun:test";
import { ALIGN_WINDOW_SEC, findInRecording } from "./align";
import { haveSharedTime, placeOther } from "./pair";

const PER_SEC = Math.round(1 / ALIGN_WINDOW_SEC);

/** Made-up talk: words of different length and level with pauses between them, the same for the same seed. */
function talk(seconds: number, seed: number): number[] {
    let state = seed;
    const next = () => {
        state = (state * 16807) % 2147483647;
        return state / 2147483647;
    };
    const levels: number[] = [];

    while (levels.length < seconds * PER_SEC) {
        const isWord = next() > 0.35;
        const level = isWord ? -30 + next() * 18 : -55 + next() * 5;
        levels.push(...Array.from({ length: 2 + Math.floor(next() * 12) }, () => level + next() * 2));
    }

    return levels.slice(0, seconds * PER_SEC);
}

const perSecond = (levels: readonly number[]) =>
    Array.from({ length: Math.floor(levels.length / PER_SEC) }, (_, i) => {
        const own = levels.slice(i * PER_SEC, (i + 1) * PER_SEC);
        return 10 * Math.log10(own.reduce((sum, db) => sum + 10 ** (db / 10), 0) / own.length);
    });

const search = (clip: readonly number[], recording: readonly number[]) => {
    const asked: number[] = [];
    const answer = findInRecording({
        clip,
        perSecond: perSecond(recording),
        closeUp: async (fromSec, toSec) => {
            asked.push(toSec - fromSec);
            return recording.slice(Math.round(fromSec * PER_SEC), Math.round(toSec * PER_SEC));
        },
    });
    return { asked, answer };
};

describe("where a clip lies in its recording", () => {
    const recording = talk(3600, 7);

    test("is found to a tenth of a second, also when the site encoded it quieter", async () => {
        const at = 2345.3;
        const from = Math.round(at * PER_SEC);
        const clip = recording.slice(from, from + 28 * PER_SEC).map((db) => db - 6);
        const { answer, asked } = search(clip, recording);
        const found = await answer;
        expect(found?.sure).toBe(true);
        expect(Math.abs((found?.atSec ?? 0) - at)).toBeLessThan(0.1);
        // Some short looks and never the whole hour.
        expect(asked.reduce((sum, sec) => sum + sec, 0)).toBeLessThan(300);
    });

    test("a clip of another stream is not sure", async () => {
        expect((await search(talk(28, 99), recording).answer)?.sure ?? false).toBe(false);
    });

    test("a jingle that plays twice is not sure either", async () => {
        const jingle = talk(20, 5);
        const twice = [...talk(300, 3), ...jingle, ...talk(300, 4), ...jingle, ...talk(300, 6)];
        const found = await search(jingle, twice).answer;
        expect(found).toMatchObject({ sure: false });
        expect(found?.score).toBeGreaterThan(0.95);
    });
});

describe("a fit that is not the whole clip", () => {
    test("the last seconds of the clip at the start of the recording are not sure", async () => {
        const clip = talk(20, 11);
        const recording = [...clip.slice(12 * PER_SEC), ...talk(120, 12)];
        let looks = 0;
        const found = await findInRecording({
            clip,
            perSecond: perSecond(recording),
            // The first look hears the start of the recording, the others hear other talk.
            closeUp: async () => (looks++ === 0 ? recording.slice(0, 23 * PER_SEC) : talk(30, 15)),
        });
        expect(found?.score).toBeGreaterThan(0.8);
        expect(found?.sure).toBe(false);
    });

    test("two looks that end at one place are no rivals", async () => {
        const recording = talk(120, 13);
        const at = 80;
        const clip = recording.slice(at * PER_SEC, (at + 20) * PER_SEC);
        // Every look that begins before the clip holds it, so several of them answer the same second.
        const found = await findInRecording({
            clip,
            perSecond: perSecond(recording),
            closeUp: async (fromSec) => (fromSec <= at ? recording.slice(Math.round(fromSec * PER_SEC)) : talk(30, 14)),
        });
        expect(found).toMatchObject({ atSec: at, sure: true });
    });
});

describe("the place of the other recording", () => {
    test("by the clocks it carries how well the two fit there, not at the best place elsewhere", () => {
        const voice = talk(20, 21);
        const other = [...talk(2, 22), ...voice, ...talk(2, 23), ...voice, ...talk(10, 24)];
        const placed = placeOther({ levels: voice, other, guessSec: 12 });
        expect(placed).toMatchObject({ offsetSec: 12, by: "clock" });
        expect(placed?.score).toBeLessThan(0.3);
        expect(placeOther({ levels: talk(20, 25), other, guessSec: null })).toBeNull();
    });
});

test("a pair has to share some time, whatever the clocks say", () => {
    const share = (offsetSec: number) => haveSharedTime({ offsetSec, ownSec: 30, otherSec: 60 });
    expect([share(0), share(59), share(-29), share(75), share(60), share(-30), share(-45)]).toEqual([
        true,
        true,
        true,
        false,
        false,
        false,
        false,
    ]);
});
