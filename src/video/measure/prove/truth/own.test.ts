import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { Channel } from "@genesiscz/utils/video/measure/channel";
import { filmPath, folderOfFilm, forgetFilm, listFilms, passesPath, saveAnswers } from "../../answers/film";
import type { ReadFilm } from "../film-reader";
import { ownAnswers } from "./own";
import { testMeter } from "./run";

const ID = "2027-01-01T10-00-00";
const COUNT = 24;
const EACH_SEC = 10;
const STEP = 0.05;

/** One person who speaks higher in the lies. */
const read: ReadFilm = async (sensor, { keepIn }) => {
    expect(keepIn).toBe(passesPath(ID));

    if (sensor.id !== "voice") {
        return { clock: null, channels: [] };
    }

    const count = (COUNT * EACH_SEC) / STEP;
    const clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.06 } as const;
    const values = Float64Array.from({ length: count }, (_, i) => {
        const answer = Math.floor((i * STEP) / EACH_SEC);
        return 120 + (answer % 2 === 0 ? 9 : 0) + (answer % 5) + 3 * Math.sin(i);
    });
    const pitch: Channel = { name: "voice.pitch", of: "sound", clock, values, noise: 1 };
    return { clock: null, channels: [pitch] };
};

test("your own recording is judged by the cards, and all of it goes away with the recording", async () => {
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: makeTempDir("own-answers-") }, async () => {
        expect(ownAnswers.missing()).toContain("readout answers");
        mkdirSync(folderOfFilm(ID), { recursive: true });
        writeFileSync(filmPath(ID), "made");
        saveAnswers(ID, {
            version: 1,
            language: "cs",
            startedAt: "2027-01-01T10:00:00.000Z",
            answers: Array.from({ length: COUNT }, (_, i) => ({
                id: `cs-${i}`,
                asks: "Popiš minulou sobotu.",
                truth: i % 2 === 0 ? "lie" : "true",
                fromSec: i * EACH_SEC,
                toSec: i * EACH_SEC + 8,
                isAsCard: i !== 3,
            })),
        });
        expect(ownAnswers.missing()).toBeNull();
        expect(ownAnswers.limits.join(" ")).toContain("--local --lang cs");

        const test = await testMeter(ownAnswers, { isNow: true, read });
        const [meter] = test.groups[0].rows;
        expect(meter).toMatchObject({ lies: 12, truths: 11, people: 1 });
        expect(meter.right?.share).toBeGreaterThan(0.9);
        // One person is one case: there is no range over people.
        expect(meter.above).toBeNull();
        expect(existsSync(test.path)).toBe(true);
        expect(listFilms()).toEqual([ID]);

        forgetFilm(ID);
        expect(existsSync(test.path)).toBe(false);
        expect(existsSync(join(passesPath(ID)))).toBe(false);
    });
});
