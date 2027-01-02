import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { seededRandom } from "@genesiscz/utils/stats/random";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import { cardsOf, LANGUAGES } from "./cards";
import { filmPath, forgetFilm, listFilms, loadAnswers } from "./film";
import { type Saved, type Script, startFilming } from "./server";

describe("the cards", () => {
    test.each(LANGUAGES.flatMap((language) => [1, 2, 3].map((seed) => [language, seed] as const)))(
        "%s, seed %i: each pair has one truth and one lie, and each half as many lies as truths",
        (language, seed) => {
            const cards = cardsOf(language, seededRandom(seed));
            const pairOf = (id: string) => id.slice(0, -1);
            const pairs = [...Map.groupBy(cards, ({ id }) => pairOf(id)).values()];
            expect(new Set(cards.map(({ asks }) => asks)).size).toBe(24);
            expect(pairs).toHaveLength(12);

            for (const pair of pairs) {
                expect(pair.map(({ truth }) => truth).sort()).toEqual(["lie", "true"]);
            }

            for (const half of [cards.slice(0, 12), cards.slice(12)]) {
                expect(half.filter(({ truth }) => truth === "lie")).toHaveLength(6);
                expect(new Set(half.map(({ id }) => pairOf(id))).size).toBe(12);
                // The first question of a pair is not more often the true one.
                expect(half.filter(({ id, truth }) => id.endsWith("a") && truth === "lie")).toHaveLength(3);
            }
        }
    );
});

describe("the page's server", () => {
    const before = env.testing.snapshot();
    beforeAll(() => env.testing.set("GENESIS_TOOLS_HOME", makeTempDir("answers-")));
    afterAll(() => env.testing.restore(before));

    /** Only a page that is done has its film packed, so what it sends before that can be any bytes. */
    const someBytes = new Uint8Array(1000).fill(7);

    async function madeMovie(): Promise<Uint8Array<ArrayBuffer>> {
        const path = join(makeTempDir("answers-film-"), "made.mp4");
        const picture = ["-f", "lavfi", "-i", "color=gray:s=64x64:r=10:d=1"];
        const sound = ["-f", "lavfi", "-i", "sine=f=200:d=1"];
        await runVideoCommand({
            command: ffmpegCommand(["-y", ...picture, ...sound, "-pix_fmt", "yuv420p", path]),
        });
        return Bun.file(path).bytes();
    }

    const post = (url: string, body: BodyInit = "{}", type = "application/json") =>
        fetch(url, { method: "POST", body, headers: { "content-type": type } });
    const start = () => startFilming({ language: "en", goneAfterMs: 20 });

    /** Sends the film in two parts, as the page does. */
    async function sendFilm(url: string, movie: Uint8Array<ArrayBuffer> = someBytes): Promise<void> {
        const half = Math.floor(movie.length / 2);

        for (const [part, bytes] of [movie.slice(0, half), movie.slice(half)].entries()) {
            expect((await post(`${url}/film?part=${part}`, bytes, "video/mp4")).status).toBe(200);
        }
    }

    test.skipIf(!Bun.which("ffmpeg"))("keeps the film with the answers, and deletes both", async () => {
        const movie = await madeMovie();
        const filming = start();
        const script: Script = await (await fetch(`${filming.url}/script`)).json();
        await sendFilm(filming.url, movie);
        expect((await post(`${filming.url}/film?part=7`, movie, "video/mp4")).status).toBe(409);
        const answers = script.cards.map((card, i) => ({ ...card, fromSec: i, toSec: i + 1, isAsCard: i > 0 }));
        const done = SafeJSON.stringify({ startedAt: "2027-01-01T10:00:00.000Z", answers });
        const saved: Saved = await (await post(`${filming.url}/done`, done)).json();
        await post(`${filming.url}/leave`);
        const id = await filming.ended;
        await filming.stop();

        expect(id).not.toBeNull();
        expect(listFilms()).toEqual([id ?? ""]);
        expect(existsSync(filmPath(id ?? ""))).toBe(true);
        expect(loadAnswers(id ?? "")?.answers).toEqual(answers);
        expect(forgetFilm(id ?? "")).toBe(true);
        expect(existsSync(saved.folder)).toBe(false);
    });

    test("keeps nothing of a page that is closed in the middle", async () => {
        const filming = start();
        await sendFilm(filming.url);
        await post(`${filming.url}/leave`);
        expect(await filming.ended).toBeNull();
        await filming.stop();
        expect(listFilms()).toEqual([]);
    });

    test("waits for a page that is loaded again, which begins at the first part", async () => {
        const filming = start();
        await sendFilm(filming.url);
        await post(`${filming.url}/leave`);
        await fetch(`${filming.url}/script`);
        await sendFilm(filming.url);
        expect(await Promise.race([filming.ended, Bun.sleep(60).then(() => "waits")])).toBe("waits");
        await filming.stop();
    });

    test("answers nobody who does not know the address", async () => {
        const filming = start();
        const { origin } = new URL(filming.url);
        expect((await fetch(`${origin}/script`)).status).toBe(404);
        await filming.stop();
    });
});
