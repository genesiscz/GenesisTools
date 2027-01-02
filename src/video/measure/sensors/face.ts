import { logger } from "@genesiscz/utils/logger";
import { median } from "@genesiscz/utils/math";
import { heavyElsewhere } from "@genesiscz/utils/process/heavy-turn";
import { type Channel, type ChannelName, type Clock, noiseOf, type Span } from "@genesiscz/utils/video/measure/channel";
import type { FaceFacts } from "@genesiscz/utils/video/measure/gate";
import { type FrameLine, nativeReady, type SeenFace, senseNative } from "./native";
import type { Sensor } from "./types";

/** Two boxes that share less than this are two faces. */
const SAME_SHARE = 0.3;
/** A face that hides behind a hand for this long is still the same one. */
const HIDDEN_SEC = 1;
/** What the face finder sees for less time than this is a pattern on a wall, or too short to compare anything. */
const LEAST_SEEN_SEC = 2;

const mean = (...values: (number | null)[]): number | null => {
    const read = values.filter((value) => value !== null);
    return read.length > 0 ? read.reduce((sum, value) => sum + value, 0) / read.length : null;
};

/** An eye is placed no better than this, as portraits that were turned by a known angle show. */
const EYE_PX = 0.35;
/** From eye to eye, as a share of the width of a face. */
const EYES_APART = 0.42;

/** A small face has few pixels from eye to eye, so the same step is a larger angle there. It is the same in every picture. */
const tiltStep = (widthPx: number): number =>
    Math.max(0.1, (Math.atan(EYE_PX / (EYES_APART * widthPx)) * 180) / Math.PI);

const READ: ReadonlyArray<
    [name: ChannelName, step: number | ((widthPx: number) => number), read: (face: SeenFace) => number | null]
> = [
    ["face.tilt", tiltStep, (face) => face.tilt],
    ["face.yaw", 0.5, (face) => face.yaw],
    ["face.lids", 0.01, (face) => mean(face.lidLeft, face.lidRight)],
    ["face.mouth", 0.01, (face) => face.mouth],
    ["face.width", 1, (face) => face.widthPx],
    ["eye.left.x", 0.001, (face) => face.eyes?.[0] ?? null],
    ["eye.left.y", 0.001, (face) => face.eyes?.[1] ?? null],
    ["eye.right.x", 0.001, (face) => face.eyes?.[2] ?? null],
    ["eye.right.y", 0.001, (face) => face.eyes?.[3] ?? null],
];

function sharedPart(a: SeenFace["box"], b: SeenFace["box"]): number {
    const width = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
    const height = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
    const shared = Math.max(0, width) * Math.max(0, height);
    return shared > 0 ? shared / (a[2] * a[3] + b[2] * b[3] - shared) : 0;
}

/** From one cut to the next; the last shot ends one step after its last picture. */
export function shotsOf(frames: readonly Pick<FrameLine, "atSec" | "cut">[]): Span[] {
    const starts = frames.filter(({ cut }, i) => cut || i === 0).map(({ atSec }) => atSec);
    const times = frames.map(({ atSec }) => atSec);
    const step = median(times.slice(1).map((at, i) => at - times[i])) ?? 0;
    return starts.map((fromSec, i) => ({ fromSec, toSec: starts[i + 1] ?? (times.at(-1) ?? 0) + step }));
}

interface Followed {
    box: SeenFace["box"];
    atSec: number;
    seen: Map<number, SeenFace>;
}

/** Each face over the pictures in which it was seen. A cut ends it: nobody knows who the next picture shows. */
function follow(frames: readonly FrameLine[]): Followed[] {
    const all: Followed[] = [];
    let open: Followed[] = [];

    for (const [index, { atSec, cut, faces }] of frames.entries()) {
        open = cut ? [] : open.filter((one) => atSec - one.atSec <= HIDDEN_SEC);
        const pairs = open
            .flatMap((one) => faces.map((face) => ({ one, face, share: sharedPart(one.box, face.box) })))
            .filter(({ share }) => share >= SAME_SHARE)
            .sort((a, b) => b.share - a.share);
        const taken = new Set<Followed | SeenFace>();

        for (const { one, face } of pairs) {
            if (!taken.has(one) && !taken.has(face)) {
                taken.add(one).add(face);
                one.seen.set(index, face);
                one.box = face.box;
                one.atSec = atSec;
            }
        }

        for (const face of faces.filter((one) => !taken.has(one))) {
            const one = { box: face.box, atSec, seen: new Map([[index, face]]) };
            open.push(one);
            all.push(one);
        }
    }

    return all;
}

/** The channels of each face, face 1 being the one that is seen longest. */
export function channelsOfFaces(frames: readonly FrameLine[]): { clock: Clock; channels: Channel[] } {
    if (frames.length === 0) {
        throw new Error("the video has no picture that could be read");
    }

    const clock: Clock = {
        kind: "frames",
        atSec: Float64Array.from(frames, ({ atSec }) => atSec),
        isRepeat: Uint8Array.from(frames, ({ repeat }) => (repeat ? 1 : 0)),
        shots: shotsOf(frames),
    };
    const whole = clock.shots[clock.shots.length - 1].toSec - clock.shots[0].fromSec;
    const least = (LEAST_SEEN_SEC * frames.length) / whole;
    const followed = follow(frames);
    const kept = followed.filter(({ seen }) => seen.size >= least).sort((a, b) => b.seen.size - a.seen.size);

    if (kept.length < followed.length) {
        logger.debug({ faces: kept.length, short: followed.length - kept.length }, "[measure] faces seen too shortly");
    }

    const channels = kept.flatMap(({ seen }, i) => {
        const widthPx = median([...seen.values()].map((face) => face.widthPx)) ?? 1;
        return READ.map(([name, step, read]): Channel => {
            const values = Float64Array.from(frames, (_, index) => {
                const face = seen.get(index);
                return (face && read(face)) ?? Number.NaN;
            });
            const least = typeof step === "number" ? step : step(widthPx);
            return { name, of: `face:${i + 1}`, clock, values, noise: noiseOf(values, least) };
        });
    });
    return { clock, channels };
}

/** So many pictures of the movie say whether there is a face and how large it is. */
const LOOKS = 12;

/** How many faces a movie shows and how wide the largest is, from a few pictures. It waits for nobody. */
export async function lookForFaces(movie: string, range: Span, signal?: AbortSignal): Promise<FaceFacts> {
    const ready = nativeReady();
    const busy = heavyElsewhere();

    if (!ready.ready || busy) {
        return { notLooked: ready.ready ? "the Mac does other heavy work now" : ready.because };
    }

    try {
        const { frames } = await senseNative({ movie, pass: "face", range, sample: LOOKS, maxLoad: 100, signal });
        const counts = frames.map(({ faces }) => faces.length).sort((a, b) => b - a);
        const widths = frames.flatMap(({ faces }) =>
            faces.length > 0 ? [Math.max(...faces.map((one) => one.widthPx))] : []
        );
        // A count that only one or two pictures have is a pattern on a wall.
        return { found: counts[Math.floor(counts.length / 4)] ?? 0, widthPx: median(widths) ?? null };
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, movie }, "[measure] nobody could look for faces");
        return { notLooked: error instanceof Error ? error.message : String(error) };
    }
}

export const faceSensor: Sensor = {
    id: "face",
    version: 2,
    key: () => "",
    guess: { workPerMinute: 60 },
    ready: async () => nativeReady(),
    async run({ movie, ask: { range }, maxLoad, signal, sense = senseNative }) {
        const { frames } = await sense({ movie, pass: "face", range, maxLoad, signal });
        return channelsOfFaces(frames);
    },
};
