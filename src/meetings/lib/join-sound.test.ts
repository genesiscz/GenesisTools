import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type JoinPart, MeetingStore } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import { planJoinSound } from "./join-sound";

function part(record: string, offsetMs: number): JoinPart {
    return {
        record,
        title: record,
        sourceId: "wisprflow",
        sourceMeetingId: record,
        zeroAt: new Date(offsetMs).toISOString(),
        offsetMs,
        endSec: offsetMs / 1000 + 1,
    };
}

describe("planning a joined record's sound move", () => {
    it("refuses one recorder file name in two later parts, before anything moves", () => {
        const store = new MeetingStore(new Storage(`meetings-join-sound-${process.pid}`));

        for (const id of ["second", "third"]) {
            mkdirSync(join(store.folder(id), "audio"), { recursive: true });
            writeFileSync(join(store.folder(id), "audio", "mic-000.m4a"), id);
        }

        const parts = [part("first", 0), part("second", 60_000), part("third", 120_000)];

        expect(() => planJoinSound({ store, keptId: "first", parts })).toThrow("nothing was moved");
    });
});
