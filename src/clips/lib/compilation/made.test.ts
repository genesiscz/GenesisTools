import { describe, expect, test } from "bun:test";
import { madeFrom } from "./made";

const record = { stamp: "s1", keys: ["intro", "a", "b"] };
const state = (over: Partial<Parameters<typeof madeFrom>[0]>) =>
    madeFrom({ record: null, stamp: "s1", edited: false, builtKeys: null, clipKeys: ["a", "b"], ...over });

describe("what stands on the disk of a video", () => {
    test("nothing, then a draft, which is not a finished file", () => {
        expect(state({})).toEqual({ kind: "none", changed: 0 });
        expect(state({ builtKeys: ["a", "b"] })).toEqual({ kind: "draft", changed: 0 });
        expect(state({ builtKeys: ["a", "old"] })).toEqual({ kind: "draft", changed: 1 });
    });

    test("a finished file stays finished until the video is another one", () => {
        expect(state({ record })).toEqual({ kind: "finished", changed: 0 });
        expect(state({ record, stamp: "s2", clipKeys: ["a", "new"] })).toEqual({ kind: "changed", changed: 1 });
        expect(state({ record, stamp: "s2" })).toEqual({ kind: "changed", changed: 0 });
        expect(state({ record, edited: true })).toEqual({ kind: "changed", changed: 0 });
    });
});
