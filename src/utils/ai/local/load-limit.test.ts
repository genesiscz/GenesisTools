import { afterEach, expect, test } from "bun:test";
import { restBetweenPieces, restMs, setLoadLimit } from "./load-limit";

afterEach(() => setLoadLimit({}));

test("the pause brings the work down to the asked share of the time", () => {
    expect([restMs(4000, 80), restMs(1000, 50), restMs(1000, 100), restMs(1000, undefined)]).toEqual([
        1000, 1000, 0, 0,
    ]);
});

test("a model rests after each piece only while a limit is set, and answers the same", async () => {
    const pauses: number[] = [];
    const model = {
        name: "speech",
        async generate(piece: string) {
            await Bun.sleep(5);
            return `${this.name}: ${piece}`;
        },
    };
    restBetweenPieces(model, async (ms) => pauses.push(ms));

    expect(await model.generate("one")).toBe("speech: one");
    expect(pauses).toHaveLength(0);

    setLoadLimit({ maxLoad: 50 });
    expect(await model.generate("two")).toBe("speech: two");
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toBeGreaterThanOrEqual(4);
});

test("a share or a thread count that means nothing is refused", () => {
    expect(() => setLoadLimit({ maxLoad: 0 })).toThrow("from 1 to 100");
    expect(() => setLoadLimit({ threads: 1.5 })).toThrow("whole number");
});
