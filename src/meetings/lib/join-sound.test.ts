import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type JoinPart, MeetingStore } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import { applyJoinSound, planJoinSound } from "./join-sound";
import { readSoundClock, saveSoundClock } from "./sound-clock";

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

    it("keeps the step and the earlier clock of a later recording", () => {
        const store = new MeetingStore(new Storage(`meetings-join-steps-${process.pid}`));
        const sources = (correctionSec: number) => ({ mic: { correctionSec, pieces: 3, clear: 3 } });
        const step = {
            lostFrom: "1970-01-01T00:01:20.000Z",
            from: "1970-01-01T00:01:30.000Z",
            sources: sources(-10),
        };
        mkdirSync(store.folder("first"), { recursive: true });
        saveSoundClock(store.folder("first"), { version: 1, sources: sources(0.1) });
        const cut = { samples: ["vs_second"], sources: sources(0.7) };
        saveSoundClock(store.folder("second"), { version: 1, sources: sources(0.2), later: [step], earlier: [cut] });

        const plan = planJoinSound({ store, keptId: "first", parts: [part("first", 0), part("second", 60_000)] });
        applyJoinSound(plan, { backup: join(store.root, "backup"), keptId: "first" });

        expect(readSoundClock(store.folder("first"))).toEqual({
            version: 1,
            sources: sources(0.1),
            later: [{ from: "1970-01-01T00:01:00.000Z", sources: sources(0.2) }, step],
            // A voice sample of the second recording still finds the clock that cut it.
            earlier: [
                {
                    samples: ["vs_second"],
                    sources: {},
                    later: [{ from: "1970-01-01T00:01:00.000Z", sources: sources(0.7) }],
                },
            ],
        });
    });
});
