import { describe, expect, it } from "bun:test";
import type { JoinPart } from "@genesiscz/utils/meetings/record";
import { joinGaps } from "./join-clock";

function part(record: string, offsetMs: number, endSec: number): JoinPart {
    return {
        record,
        title: record,
        sourceId: "wisprflow",
        sourceMeetingId: record,
        zeroAt: new Date(offsetMs).toISOString(),
        offsetMs,
        endSec,
    };
}

describe("the gaps of a joined record", () => {
    it("names a gap only where nothing was recorded, not between recordings that abut", () => {
        const parts = [part("first", 0, 60), part("second", 60_000, 90), part("third", 120_000, 150)];
        const gaps = joinGaps({ join: { version: 1, at: new Date(0).toISOString(), backup: "/b", parts } });

        expect(gaps.map((gap) => [gap.fromSec, gap.toSec])).toEqual([[90, 120]]);
    });
});
