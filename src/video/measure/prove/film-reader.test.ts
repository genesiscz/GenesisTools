import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { Sensor } from "../sensors/types";
import { openFilmReader, type ProofFilm, SomebodyIsHere } from "./film-reader";

const ask = { range: { fromSec: 0, toSec: 1 }, points: [], area: null, speakers: null, wordsFile: null };

/** Counts how often a film is made and read. */
function material() {
    const count = { made: 0, read: 0, load: 0 };
    const film = (key: string): ProofFilm => ({
        key,
        make: async () => {
            count.made++;
            return "/made/film.wav";
        },
    });
    const sensor: Sensor = {
        id: "voice",
        version: 1,
        key: () => "",
        guess: { workPerMinute: 1 },
        ready: async () => ({ ready: true }),
        run: async ({ maxLoad }) => {
            count.read++;
            count.load = maxLoad;
            const clock = { kind: "steps", fromSec: 0, stepSec: 0.5, count: 2, windowSec: 0.5 } as const;
            const values = Float64Array.from([-20, Number.NaN]);
            return { clock: null, channels: [{ name: "sound.level", of: "sound", clock, values, noise: 0.1 }] };
        },
    };
    return { count, film, sensor };
}

const gone = async () => ({ idleSeconds: 3600, locked: false });
const typing = async () => ({ idleSeconds: 2, locked: false });

test("a film is made and read once, also when the next run asks for it while somebody uses the Mac", async () => {
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: makeTempDir("film-reader-") }, async () => {
        const { count, film, sensor } = material();
        const folder = makeTempDir("film-reader-films-");
        const first = openFilmReader({ set: "test", folder, isNow: false, presence: gone });
        const read = await first.read(sensor, film("one"), ask);
        expect(Array.from(read.channels[0].values)).toEqual([-20, Number.NaN]);
        expect(count.load).toBeLessThan(100);

        const second = openFilmReader({ set: "test", folder, isNow: false, presence: typing });
        const again = await second.read(sensor, film("one"), ask);
        expect(Array.from(again.channels[0].values)).toEqual([-20, Number.NaN]);
        expect(count).toMatchObject({ made: 1, read: 1 });

        expect(second.read(sensor, film("two"), ask)).rejects.toBeInstanceOf(SomebodyIsHere);
        expect(count).toMatchObject({ made: 1, read: 1 });
    });
});

test("somebody who wants it now gets it with a lower load, and a whole run forgets films that nobody makes", async () => {
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: makeTempDir("film-reader-") }, async () => {
        const { count, film, sensor } = material();
        const folder = makeTempDir("film-reader-films-");
        openFilmReader({ set: "sentences", folder, isNow: false, presence: gone }).dropOthers();
        const away = openFilmReader({ set: "test", folder, isNow: false, presence: gone });
        await away.read(sensor, film("old"), ask);
        const load = count.load;

        const now = openFilmReader({ set: "test", folder, isNow: true, presence: typing });
        await now.read(sensor, film("new"), ask);
        expect(count.load).toBeLessThan(load);
        now.dropOthers();

        await openFilmReader({ set: "test", folder, isNow: true }).read(sensor, film("old"), ask);
        expect(count.made).toBe(3);
        expect(existsSync(join(folder, "sensed.jsonl"))).toBe(false);
    });
});
