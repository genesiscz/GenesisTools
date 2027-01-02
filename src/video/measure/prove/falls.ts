import { join } from "node:path";
import { seededRandom } from "@genesiscz/utils/stats/random";
import { fall } from "@genesiscz/utils/video/measure/detectors/fall";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { madeThrow } from "@genesiscz/utils/video/measure/prove/made-throw";
import type { Shown } from "@genesiscz/utils/video/measure/prove/trial";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { heightOf } from "@genesiscz/utils/video/measure/thing";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import { pointsSensor } from "../sensors/points";
import { filmKey, type ProofFilm } from "./film-reader";
import type { ProofSet } from "./types";

/** The Earth, the Moon and Mars, each with two throws of different speed in m/s. */
const THROWS = [
    { place: "Earth", pull: 9.81, speeds: [3.4, 3.0] },
    { place: "Earth", pull: 9.81, speeds: [2.8, 3.6] },
    { place: "Earth", pull: 9.81, speeds: [3.2, 2.6] },
    { place: "Moon", pull: 1.62, speeds: [1.2, 1.0] },
    { place: "Moon", pull: 1.62, speeds: [0.9, 1.3] },
    { place: "Mars", pull: 3.71, speeds: [1.9, 1.6] },
    { place: "Mars", pull: 3.71, speeds: [1.5, 2.1] },
] as const;

interface PictureDamage {
    say: string;
    fps: number;
    /** A phone does not take its pictures evenly: so many parts of a step early or late. */
    uneven?: number;
    shake?: number;
    filter?: string;
    crf?: number;
}

const DAMAGE: readonly PictureDamage[] = [
    { say: "30 pictures a second, in the hand", fps: 30 },
    { say: "on a tripod", fps: 30, shake: 0 },
    { say: "60 pictures a second", fps: 60 },
    { say: "24 pictures a second", fps: 24 },
    { say: "15 pictures a second", fps: 15 },
    { say: "pictures at uneven times", fps: 30, uneven: 0.3 },
    { say: "strong compression", fps: 30, crf: 38 },
    { say: "320 pixels wide", fps: 30, filter: "scale=320:180" },
    { say: "a dark room with grain", fps: 30, filter: "eq=contrast=0.4:brightness=-0.15,noise=alls=8:allf=t" },
];

/** Somebody clicks this near to the place, and lays a ruler this well. */
const CLICK_PX = 1.5;
const RULER_PX = 2;

/** A ball that is thrown up and caught, drawn with a known pull. */
export const falls: ProofSet = {
    id: "falls",
    what: "drawn throws of a ball",
    detectors: [fall.id],
    async shown({ folder, isQuick, signal, onProgress, read }) {
        const shown: Shown[] = [];
        const damages = isQuick ? DAMAGE.slice(0, 2) : DAMAGE;
        const films = isQuick ? THROWS.slice(2, 4) : THROWS;

        for (const [d, { say, fps, uneven = 0, shake = 1, filter = "null", crf = 20 }] of damages.entries()) {
            onProgress?.(`falls: ${say}`, d / damages.length);

            for (const [i, { place, pull, speeds }] of films.entries()) {
                signal?.throwIfAborted();
                const random = seededRandom(3000 + i);
                const timeOf = (picture: number) => (picture + uneven * Math.sin(1.7 * picture)) / fps;
                const film = madeThrow({ pull, speeds, timeOf, shake, random });
                const name = `throw ${i + 1} (${place})`;
                const size = `${film.width}x${film.height}`;
                // The usual clock of a file has one tick for each picture, which would make the times even again.
                const times = `settb=1/90000,setpts=(N+${uneven}*sin(1.7*N))/(${fps}*TB)`;
                const asRead = ["-f", "rawvideo", "-pix_fmt", "gray", "-s", size, "-framerate", String(fps)];
                const clock = ["-fps_mode", "vfr", "-enc_time_base", "1/90000", "-video_track_timescale", "90000"];
                const coded = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", String(crf)];
                const shape = ["-vf", `${times},${filter}`, ...clock, ...coded];
                const thrown: ProofFilm = {
                    key: filmKey(film.pixels, ...asRead, ...shape),
                    async make() {
                        const raw = join(folder, "pictures.gray");
                        const movie = join(folder, `throw-${d}-${i}.mp4`);
                        await Bun.write(raw, film.pixels);
                        await runVideoCommand({
                            command: ffmpegCommand(["-y", ...asRead, "-i", raw, ...shape, movie]),
                            signal,
                        });
                        return movie;
                    },
                };
                const scale = filter.startsWith("scale=320") ? 0.5 : 1;
                const near = (at: number) => scale * (at + CLICK_PX * (2 * random() - 1));
                const point = (pointName: string, [x, y]: readonly [number, number], still: boolean) => ({
                    name: pointName,
                    x: near(x),
                    y: near(y),
                    atSec: 0,
                    still,
                });
                const points = [
                    point("ball", film.ball, false),
                    ...film.still.map((at, k) => point(`wall ${k + 1}`, at, true)),
                ];
                const seconds = film.pixels.length / (film.width * film.height) / fps;
                const range = { fromSec: 0, toSec: seconds };
                const ask = { range, points, area: null, speakers: null, wordsFile: null };
                const { channels } = await read(pointsSensor, thrown, ask);
                const length = {
                    pixels: scale * (film.pixelsPerMetre + RULER_PX * (2 * random() - 1)),
                    pixelsError: scale * RULER_PX,
                    metres: 1,
                    metresError: 0.005,
                    source: "a made ruler",
                };
                const still = points.filter((one) => one.still).map((one) => `thing:${one.name}` as const);
                const height = heightOf(channels, { thing: "thing:ball", still, length });
                const evidence = gatherEvidence({
                    channels: "missing" in height ? channels : [...channels, height],
                    words: null,
                    turns: null,
                    length,
                    cuts: [],
                });
                const { readings, ran } = runDetectors([fall], evidence, ["thing:ball"]);
                const [answer] = ran;
                const refused =
                    "missing" in height ? height.missing : answer.answer === "missing" ? answer.because : null;
                shown.push({
                    detector: fall.id,
                    condition: say,
                    source: "made",
                    person: name,
                    material: name,
                    seconds,
                    isKeptBack: false,
                    known: film.flights.map((flight) => ({ ...flight, value: pull })),
                    readings,
                    ...(refused ? { refused } : {}),
                });
            }
        }

        return shown;
    },
};
