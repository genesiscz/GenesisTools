import { runVideoCommand } from "@genesiscz/utils/video/process";
import { middleOf, sharedArea } from "../crop";
import { type Box, type Fact, type FactOf, type FactsFile, factsOf, startOf } from "../facts";
import { barSpans, stillThings } from "../still-frames";
import { bannersIn } from "./banners";
import { cutOutPerson } from "./cut-out-person";
import { isFull } from "./layouts";
import { partsWithPauses, pauseEnd, pauseFlags, pauseStart } from "./pauses";
import { hisViews, isOne } from "./people";
import { type Picture, type Pictures, readPictures } from "./pictures";
import { likeness, roomOf, usualOf } from "./presence";
import type { SceneEnd } from "./spans";
import { calmed, fitsOf, oneForEach, type Stretch, stretchesOf } from "./timeline";
import { findViews, THERE, type View } from "./views";
import { clearSpans, type Face, someOf } from "./window-finder";

/** The scan knows by this which clips were looked at for scenes. A higher version looks again. */
export const SCENE_SENSOR = { id: "scene", version: 6 } as const;
/** What this look writes. The heads are sorted anew, because a face beside the camera belongs to the game. */
export const SCENE_KINDS: ReadonlySet<Fact["kind"]> = new Set([
    "scene",
    "still",
    "banner",
    "bars",
    "webcam-box",
    "head",
    "other-face",
]);

const FPS = 5;
/** A long recording is looked at less often, so that it costs no more memory than a clip of three minutes. */
const MOST_PICTURES = 900;
/** Whoever watches needs this long to understand a layout. */
export const LEAST_SCENE_SEC = 1.8;
/** At the start of a clip nobody has understood another layout yet. */
const LEAST_EDGE_SEC = 0.6;
/** Overlays are told from the game by time: a shorter scene is too short for it. */
const LEAST_FOR_OVERLAYS_SEC = 6;
/** A second person is there for most of a scene, in a window whose room stands still. */
const SECOND = { share: 0.6, own: 0.35, sure: 0.5, area: 0.25 };
/** How far a change can be from where five pictures a second put it. */
const REACH_SEC = { before: 0.5, after: 0.35 };

export interface SceneScan {
    movie: string;
    durationSec: number;
    /** Every face of the clip, five times a second. */
    faces: readonly Face[];
    /** Windows of other clips of this streamer: they are found also when no face is seen in them. */
    known?: readonly Box[];
    /** Windows that a person said are no camera. */
    refused?: readonly Box[];
    signal?: AbortSignal;
}

/** A window over more of the picture than this was drawn too large around a person without a frame. */
const isSmall = ({ width, height }: Box) => width * height <= SECOND.area;

/** The person under a face, as wide as three heads and down to the edge: he has no window of his own when he is cut out. */
function bodyOf({ box }: Face): Box {
    const x = Math.max(0, box.x - box.width);
    const y = Math.max(0, box.y - box.height);
    return { x, y, width: Math.min(1, box.x + 2 * box.width) - x, height: 1 - y };
}

/** The scenes of a clip, what stands still in them, and the bars beside the picture. */
export async function findScenes(input: SceneScan): Promise<Fact[]> {
    const { movie, durationSec, faces, known, refused, signal } = input;
    const fps = Math.min(FPS, MOST_PICTURES / Math.max(1, durationSec));
    const pictures = await readPictures({ movie, fps, signal });
    const { all, views, rough } = scenesIn(pictures, { durationSec, faces, known, refused });
    const placed = withoutGuesses(withPerson(rough, { durationSec, faces, refused }), faces);
    const parts = placed.flatMap((stretch) => withPauses(stretch, pictures));
    const stretches = await exact(parts, views, movie, signal);
    const scenes = stretches.map((stretch, index): FactOf<"scene"> => {
        const { fromSec, toSec, view, sure } = stretch;
        const seen = within(pictures, stretch);
        const second = secondCamera(view, all, seen);
        return {
            kind: "scene",
            fromSec,
            toSec,
            camera: placeOf(stretch),
            ...(stretch.person ? { cutOut: true } : {}),
            ...(second ? { second } : {}),
            // The menu of a paused game stands still, and is no overlay.
            overlays: stretch.paused ? [] : overlaysOf(seen, stretch, pictures.stepSec),
            ...(stretch.paused ? { paused: true } : {}),
            sure: Math.round((view || stretch.person ? sure : 0.7) * 100) / 100,
            ended: endOf(stretch, stretches[index + 1]),
        };
    });
    const each = Math.max(1, Math.round(1 / pictures.stepSec));
    const still = scenes.flatMap(({ fromSec, toSec, overlays }) =>
        overlays.map((box) => ({ kind: "still" as const, fromSec, toSec, box }))
    );
    return [
        ...scenes,
        ...still,
        ...bannersIn(pictures, [
            ...all.flatMap(({ kind, box }) => (kind === "window" && isSmall(box) ? [box] : [])),
            ...faces.map(bodyOf),
        ]),
        ...barSpans(
            pictures.list.filter((_, index) => index % each === 0),
            durationSec
        ),
    ];
}

/** Where the streamer stands in a stretch: in a camera, or cut out in front of the game. */
const placeOf = ({ view, person }: Stretch): Box | null => view?.box ?? person ?? null;

/** How sure a person without a window is: his face stayed in one corner, and no edge can prove more. */
const PERSON_SURE = 0.8;

/** Stretches without a camera, or with a window that is not his, in which he stands cut out in front of the game. */
function withPerson(
    stretches: readonly Stretch[],
    { durationSec, faces, refused = [] }: Pick<SceneScan, "durationSec" | "faces" | "refused">
): Stretch[] {
    const usual = cutOutPerson(faces, { fromSec: 0, toSec: durationSec });
    const list: Stretch[] = [];

    for (const stretch of stretches) {
        const here = stretch.view?.kind === "full" ? null : cutOutPerson(faces, stretch);
        // He leans now and then, and stands in one place all the same.
        const person = here && usual && sharedArea(here, usual) >= 0.5 ? usual : here;
        const isHis = person && stretch.view && sharedArea(person, stretch.view.box) > 0.2;
        const isNone = !person || isHis || refused.some((other) => sharedArea(other, person) >= 0.5);
        const last = list.at(-1);

        if (isNone) {
            list.push(stretch);
        } else if (last?.person === person) {
            last.toSec = stretch.toSec;
        } else {
            list.push({ ...stretch, view: null, person, sure: PERSON_SURE });
        }
    }

    return list;
}

/** Below this a new camera is a guess: a red picture or a page of the game has edges that look like a window. */
const GUESS = 0.5;
/** So many of his faces have to stand where he stood before. */
const STILL_THERE = 0.6;

/** A new camera that is only a guess does not count while his head is still where he stood before. */
export function withoutGuesses(stretches: readonly Stretch[], faces: readonly Face[]): Stretch[] {
    const list: Stretch[] = [];

    for (const stretch of stretches) {
        const last = list.at(-1);
        const before = last && placeOf(last);
        const here = faces.filter(({ atSec }) => atSec >= stretch.fromSec && atSec < stretch.toSec);
        const there = before ? here.filter(({ box }) => holds(before, middleOf(box))) : [];
        const isGuess = stretch.view !== null && stretch.sure < GUESS && (last?.sure ?? 0) >= GUESS;

        if (last && isGuess && here.length > 0 && there.length >= STILL_THERE * here.length) {
            last.toSec = stretch.toSec;
        } else {
            list.push({ ...stretch });
        }
    }

    return list;
}

/** A camera in a window shows on while the game behind it is on pause, and then the camera is what there is to see. */
function withPauses(stretch: Stretch, pictures: Pictures): Stretch[] {
    const camera = placeOf(stretch);

    if (!camera || isFull(camera)) {
        return [stretch];
    }

    const flags = pauseFlags(within(pictures, stretch), camera, pictures.stepSec);
    return partsWithPauses(stretch, flags, pictures.stepSec).map((part) => ({ ...stretch, ...part }));
}

/** Every place in which somebody's camera stands, which of them are the streamer's, and when each one shows. */
export function scenesIn(
    pictures: Pictures,
    { durationSec, faces, known = [], refused = [] }: Omit<SceneScan, "movie" | "signal">
): { all: View[]; views: View[]; rough: Stretch[] } {
    const isRefused = ({ box }: View) => refused.some((other) => sharedArea(other, box) >= 0.5);
    const found = findViews(pictures, faces, known).filter((view) => !isRefused(view));
    const all = [...found, ...knownViews(known, found, pictures).filter((view) => !isRefused(view))];
    const views = hisViews(all, pictures);
    const places = oneForEach(stretchesOf(views, pictures, durationSec), isPlace);
    return { all, views, rough: calmed(places, { leastSec: LEAST_SCENE_SEC, edgeSec: LEAST_EDGE_SEC }) };
}

/** The same camera at the same place, whatever the person in front of it does. */
const isPlace = (a: View, b: View) =>
    a.kind === b.kind && (a.kind === "full" ? isOne(a, b) : sharedArea(a.box, b.box) >= 0.8);

const within = ({ list, stepSec, fromSec }: Pictures, stretch: { fromSec: number; toSec: number }): Picture[] =>
    list.slice(
        Math.max(0, Math.ceil((stretch.fromSec - fromSec) / stepSec)),
        Math.ceil((stretch.toSec - fromSec) / stepSec)
    );

/** Windows that other clips of the streamer showed, where their edges stand in this one too. */
function knownViews(known: readonly Box[], found: readonly View[], pictures: Pictures): View[] {
    return known.flatMap((box): View[] => {
        if (isFull(box) || found.some((view) => view.kind === "window" && sharedArea(view.box, box) >= 0.7)) {
            return [];
        }

        const { pictures: seen, sure } = clearSpans(box, pictures);
        const room = seen.length * pictures.stepSec >= LEAST_SCENE_SEC ? roomOf(box, seen) : null;
        return room
            ? [
                  {
                      kind: "window",
                      box,
                      room,
                      sure,
                      own: room.still * (1 - box.width * box.height),
                      seconds: seen.length * pictures.stepSec,
                      usual: usualOf(seen),
                  },
              ]
            : [];
    });
}

/** Somebody else in a window of his own while the camera shows: a guest, a friend in the call. */
function secondCamera(view: View | null, views: readonly View[], seen: readonly Picture[]): Box | null {
    const some = someOf(seen);
    const others = views.filter(
        (other) =>
            other !== view &&
            other.kind === "window" &&
            other.own >= SECOND.own &&
            other.sure >= SECOND.sure &&
            other.box.width * other.box.height <= SECOND.area &&
            (!view || view.kind === "window") &&
            (!view || sharedArea(other.box, view.box) < 0.05) &&
            some.filter((picture) => likeness(other.room, picture) >= THERE).length >= SECOND.share * some.length
    );
    return others.sort((a, b) => b.own * b.sure - a.own * a.sure)[0]?.box ?? null;
}

function overlaysOf(seen: readonly Picture[], stretch: Stretch, stepSec: number): Box[] {
    const { fromSec, toSec, view } = stretch;
    const camera = placeOf(stretch);

    if (toSec - fromSec < LEAST_FOR_OVERLAYS_SEC || seen.length * stepSec < LEAST_FOR_OVERLAYS_SEC) {
        return [];
    }

    // The room behind a camera stands still too, and is no overlay.
    return view?.kind === "full"
        ? []
        : stillThings(someOf(seen)).filter((box) => !camera || !holds(camera, middleOf(box)));
}

const holds = (box: Box, { x, y }: { x: number; y: number }) =>
    x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;

/** The same size within this is a window that moved. */
const SAME_SIZE = 1.15;

function endOf(stretch: Stretch, next: Stretch | undefined): SceneEnd {
    if (!next) {
        return "clip-ended";
    }

    const [now, then] = [placeOf(stretch), placeOf(next)];

    if (!now || !then) {
        return now ? "camera-gone" : "camera-came";
    }

    if (now === then) {
        return next.paused ? "game-paused" : "game-went-on";
    }

    const grown = Math.sqrt((then.width * then.height) / (now.width * now.height));

    if (grown > SAME_SIZE || grown < 1 / SAME_SIZE) {
        return grown > 1 ? "camera-grew" : "camera-shrank";
    }

    return sharedArea(now, then) > 0.9 ? "scene-changed" : "camera-moved";
}

/** Puts each change on the first frame that shows the new scene. In a fade it is the frame that looks more like it. */
async function exact(
    stretches: readonly Stretch[],
    views: readonly View[],
    movie: string,
    signal?: AbortSignal
): Promise<Stretch[]> {
    const list = stretches.map((stretch) => ({ ...stretch }));

    for (let index = 1; index < list.length; index++) {
        const before = list[index - 1];
        const after = list[index];
        const range = {
            fromSec: Math.max(before.fromSec, after.fromSec - REACH_SEC.before),
            toSec: Math.min(after.toSec, after.fromSec + REACH_SEC.after),
        };
        const { times, list: frames } = await everyFrame(movie, range, signal);
        const camera = placeOf(before);
        const at =
            camera && camera === placeOf(after)
                ? (after.paused ? pauseStart : pauseEnd)(frames, camera)
                : changeIn(frames, before.view, after.view, views);

        if (at > 0 && at < frames.length) {
            // Rounded down: a time after the frame would show it once in the old layout.
            const atSec = Math.floor(times[at] * 10_000) / 10_000;
            before.toSec = atSec;
            after.fromSec = atSec;
        }
    }

    return list;
}

/** The first frame of the second view, so that both sides together fit best. */
export function changeIn(
    frames: readonly Picture[],
    before: View | null,
    after: View | null,
    views: readonly View[]
): number {
    const place = (view: View | null) => (view ? views.indexOf(view) : views.length);
    const fits = frames.map((frame) => fitsOf(views, frame));
    let gain = 0;
    let best = { gain: 0, at: 0 };

    for (const [index, fit] of fits.entries()) {
        gain += fit[place(before)] - fit[place(after)];

        if (gain > best.gain) {
            best = { gain, at: index + 1 };
        }
    }

    return best.at;
}

async function everyFrame(
    movie: string,
    { fromSec, toSec }: { fromSec: number; toSec: number },
    signal?: AbortSignal
): Promise<{ times: number[]; list: readonly Picture[] }> {
    const packets = await runVideoCommand({
        command: [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-read_intervals",
            `${Math.max(0, fromSec - 0.001).toFixed(3)}%${(toSec + 0.2).toFixed(3)}`,
            "-show_entries",
            "packet=pts_time",
            "-of",
            "csv=p=0",
            movie,
        ],
        signal,
    });
    const times = packets
        .split("\n")
        .map((line) => Number.parseFloat(line))
        .filter((sec) => sec >= fromSec - 0.0005 && sec < toSec)
        .sort((a, b) => a - b);
    const { list } = await readPictures({ movie, fps: null, range: { fromSec, toSec }, signal });
    const count = Math.min(times.length, list.length);
    return { times: times.slice(0, count), list: list.slice(0, count) };
}

/** The facts of a clip with its scenes: the windows of the camera follow from them, and the faces are sorted by them. */
export function withScenes(facts: FactsFile, scenes: readonly Fact[]): FactsFile {
    const spans = scenes.flatMap((fact) => (fact.kind === "scene" ? [fact] : []));
    const hasCamera = spans.some(({ camera }) => camera !== null);
    const faces = facts.facts.filter((fact) => fact.kind === "head" || fact.kind === "other-face");
    const sorted = faces.map((face): Fact => {
        const scene = spans.find(({ fromSec, toSec }) => face.atSec >= fromSec && face.atSec < toSec) ?? spans.at(-1);
        // Beside the camera a face is one of the game. A clip that has no camera at all is a video of people.
        const isHis = scene?.camera ? holds(scene.camera, middleOf(face.box)) : !hasCamera;
        return isHis
            ? { ...face, kind: "head", mouthOpen: "mouthOpen" in face ? face.mouthOpen : null }
            : { kind: "other-face", atSec: face.atSec, box: face.box };
    });
    const windows: Array<FactOf<"webcam-box">> = [];

    for (const { camera, fromSec, toSec, sure } of spans) {
        const last = windows.at(-1);

        if (!camera || isFull(camera)) {
            continue;
        }

        // The window stands on while the game is on pause, so that is one window.
        if (last && last.toSec === fromSec && sharedArea(last.box, camera) > 0.99) {
            last.toSec = toSec;
            last.score = Math.max(last.score, sure);
        } else {
            windows.push({ kind: "webcam-box", fromSec, toSec, box: camera, score: sure });
        }
    }

    return {
        ...facts,
        sensors: [...facts.sensors.filter((sensor) => sensor.id !== SCENE_SENSOR.id), { ...SCENE_SENSOR }],
        facts: [...facts.facts.filter((fact) => !SCENE_KINDS.has(fact.kind)), ...scenes, ...sorted, ...windows].sort(
            (a, b) => startOf(a) - startOf(b)
        ),
    };
}

/** Looks at a scanned clip once more, because more is known about the windows of its streamer. */
export async function scenesAgain(
    facts: FactsFile,
    { known, refused, signal }: Pick<SceneScan, "known" | "refused" | "signal">
): Promise<FactsFile> {
    const { movie, durationSec } = facts;
    return withScenes(facts, await findScenes({ movie, durationSec, faces: facesOf(facts), known, refused, signal }));
}

/** Every face of a scan, wherever it stands. */
const facesOf = (facts: FactsFile): Face[] =>
    [...factsOf(facts, "head"), ...factsOf(facts, "other-face")].map(({ atSec, box }) => ({ atSec, box }));
