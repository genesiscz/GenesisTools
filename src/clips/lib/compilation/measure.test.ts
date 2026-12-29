import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopwatch } from "./measure";

describe("the stopwatch of a build", () => {
    test("counts each step, keeps the longest part and sizes a shared file once", async () => {
        let ms = 0;
        const clock = stopwatch(() => ms);
        const take = (sec: number) => async () => {
            ms += sec * 1000;
        };
        await clock.time("parts", take(4));
        await clock.time("parts", take(9));
        await clock.time("join", take(2));
        const file = join(mkdtempSync(join(tmpdir(), "measure-")), "a.mp4");
        writeFileSync(file, "12345");

        expect(clock.measured({ parts: [file, file], movie: file })).toEqual({
            partsSec: 13,
            longestPartSec: 9,
            joinSec: 2,
            writeSec: 0,
            totalSec: 15,
            partsBytes: 5,
            movieBytes: 5,
        });
    });
});
