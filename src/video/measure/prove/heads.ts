import { join } from "node:path";
import { median } from "@genesiscz/utils/math";
import { seededRandom } from "@genesiscz/utils/stats/random";
import { type Channel, timeAt } from "@genesiscz/utils/video/measure/channel";
import { tilt } from "@genesiscz/utils/video/measure/detectors/tilt";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import type { Shown } from "@genesiscz/utils/video/measure/prove/trial";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import { faceSensor } from "../sensors/face";
import { collected, collectedPath } from "./collected";
import { filmKey, type ProofFilm } from "./film-reader";
import type { ProofSet } from "./types";

const ID = "nasa-portraits";
/** Numbers of the archive. No name of a person stands here. */
const PORTRAITS = [
    ...["jsc2003e41874", "jsc2009e228735", "jsc2010e008396", "jsc2010e008472", "jsc2010e013041", "jsc2013e079278"],
    ...["s90-45390", "s92-44959", "s92-44960", "S95-08801", "S97-06558", "S99-08629"],
];
const fileOf = (portrait: string): string => `${portrait}.jpg`;

/** The head stays so long in one place, as long as a window of the detector. */
const STEP_SEC = 0.5;
const STEPS = 26;
const MOVE_SEC = 0.2;
/** A head that listens still moves a little. */
const WOBBLE_DEG = 1.5;
/** It is never quite still either: pictures that are all the same count as one, and a clue refuses so few of them. */
const SWAY = { share: 0.015, hertz: 1.1 } as const;
/** It leans for two steps, by 6 to 20 degrees to one side. */
const LEAN = { first: 9, steps: 2, leastDeg: 6, mostDeg: 20 } as const;

const DAMAGE = [
    { say: "a clear picture", fps: 24, filter: "scale=960:-2", crf: 20 },
    { say: "a face of 130 pixels", fps: 24, filter: "scale=480:-2", crf: 20 },
    { say: "a face of 90 pixels", fps: 24, filter: "scale=336:-2", crf: 20 },
    { say: "strong compression", fps: 24, filter: "scale=640:-2", crf: 40 },
    {
        say: "a dark room with grain",
        fps: 24,
        filter: "scale=640:-2,eq=contrast=0.4:brightness=-0.15,noise=alls=8:allf=t",
        crf: 20,
    },
    { say: "12 pictures a second", fps: 12, filter: "scale=640:-2", crf: 20 },
] as const;

/** The angle at each time, for ffmpeg: from step to step in a fifth of a second. */
const angleExpression = (angles: readonly number[]): string =>
    angles
        .map((angle, i) => {
            const end = (i + 1) * STEP_SEC;
            const next = angles[i + 1] ?? angle;
            const moved = `clip((t-${(end - MOVE_SEC).toFixed(3)})/${MOVE_SEC},0,1)`;
            return `gte(t,${i * STEP_SEC})*lt(t,${end})*(${angle.toFixed(3)}+${(next - angle).toFixed(3)}*${moved})`;
        })
        .join("+");

/** How a person holds the head in the portrait itself: what is read, less the turn that we made. */
function ownTilt(channel: Channel, angles: readonly number[]): number {
    const rests = Array.from(channel.values).flatMap((value, i) => {
        const at = timeAt(channel.clock, i);
        const step = Math.floor(at / STEP_SEC);
        const isMoving = at - step * STEP_SEC > STEP_SEC - MOVE_SEC;
        return Number.isNaN(value) || isMoving || step >= angles.length ? [] : [value - angles[step]];
    });
    return median(rests) ?? 0;
}

/**
 * Twelve portraits that are turned by a known angle. The turn is known and the tilt in the portrait is not, so this set says
 * how well a change of the head is read, and nothing about a constant error.
 */
export const heads: ProofSet = {
    id: "heads",
    what: "turned portraits",
    detectors: [tilt.id],
    collected: collected({
        id: ID,
        say: "12 official portraits (NASA Image and Video Library)",
        page: "https://images.nasa.gov",
        licence: "public domain",
        megabytes: 3,
        files: PORTRAITS.map((portrait) => ({
            path: fileOf(portrait),
            url: `https://images-assets.nasa.gov/image/${portrait}/${portrait}~medium.jpg`,
        })),
    }),
    async shown({ folder, isQuick, signal, onProgress, read }) {
        const shown: Shown[] = [];
        const damages = isQuick ? DAMAGE.slice(0, 2) : DAMAGE;
        const seconds = STEPS * STEP_SEC;
        const own = new Map<string, number>();

        for (const [d, { say, fps, filter, crf }] of damages.entries()) {
            onProgress?.(`heads: ${say}`, d / damages.length);

            for (const [i, portrait] of (isQuick ? PORTRAITS.slice(0, 3) : PORTRAITS).entries()) {
                signal?.throwIfAborted();
                const random = seededRandom(4000 + i);
                const side = random() < 0.5 ? -1 : 1;
                const lean = side * (LEAN.leastDeg + random() * (LEAN.mostDeg - LEAN.leastDeg));
                const first = LEAN.first + Math.floor(random() * 8);
                const angles = Array.from({ length: STEPS }, (_, step) =>
                    step >= first && step < first + LEAN.steps ? lean : WOBBLE_DEG * (2 * random() - 1)
                );
                // The upper part, so that the head is near the middle and turns in its place.
                const sway = `crop=iw*${1 - 2 * SWAY.share}:ih:iw*${SWAY.share}*(1+sin(2*PI*${SWAY.hertz}*t)):0`;
                const turn = `crop=iw:0.75*iw:0:0,rotate=a='PI/180*(${angleExpression(angles)})':fillcolor=gray,${sway}`;
                const picture = collectedPath(ID, fileOf(portrait));
                const still = ["-loop", "1", "-framerate", String(fps), "-t", String(seconds)];
                const coded = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", String(crf)];
                const shape = ["-vf", `${turn},${filter}`, ...coded];
                const film: ProofFilm = {
                    key: filmKey(await Bun.file(picture).bytes(), ...still, ...shape),
                    async make() {
                        const movie = join(folder, `head-${d}-${i}.mp4`);
                        await runVideoCommand({
                            command: ffmpegCommand(["-y", ...still, "-i", picture, ...shape, movie]),
                            signal,
                        });
                        return movie;
                    },
                };
                const ask = {
                    range: { fromSec: 0, toSec: seconds },
                    points: [],
                    area: null,
                    speakers: null,
                    wordsFile: null,
                };
                const { channels } = await read(faceSensor, film, ask);
                const tilts = channels.find(({ name, of }) => name === "face.tilt" && of === "face:1");

                if (tilts && !own.has(portrait)) {
                    own.set(portrait, ownTilt(tilts, angles));
                }

                const evidence = gatherEvidence({ channels, words: null, turns: null, cuts: [] });
                const { readings, ran } = runDetectors([tilt], evidence, ["face:1"]);
                const [answer] = ran;
                shown.push({
                    detector: tilt.id,
                    condition: say,
                    source: "made",
                    person: portrait,
                    material: portrait,
                    seconds,
                    isKeptBack: i % 2 === 1,
                    known: [
                        {
                            fromSec: first * STEP_SEC,
                            toSec: (first + LEAN.steps) * STEP_SEC,
                            value: (own.get(portrait) ?? 0) + lean,
                        },
                    ],
                    readings,
                    ...(answer.answer === "missing" ? { refused: answer.because ?? "no reason was given" } : {}),
                });
            }
        }

        return shown;
    },
};
