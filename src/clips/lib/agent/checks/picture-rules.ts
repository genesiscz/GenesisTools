import { median } from "../../motion";
import { LAYER_NAMES } from "../../scenes/layouts";
import { clipSecondAt, lengthOf } from "../clock";
import { viewsAt } from "../views";
import { changeOf, type Evidence, type Face, LOOK } from "./evidence";
import type { Finding } from "./finding";
import { steadyRepair } from "./layout-repair";
import { type Cells, cellsOf, middleOf, openPart, type Part, partsOf, STEP_SEC, stretches } from "./parts";

/** What a phone in daylight still shows is above this (0..255). */
const DARK_LIGHT = 22;
const BLACK_LIGHT = 6;
/** A part of the picture that is darker than this over nearly all of its points shows nothing. */
const DARK_SHARE = 0.9;
const DARK_LEAST_SEC = 3;
const BLACK_LEAST_SEC = 0.5;
const STILL_CHANGE = 0.12;
const STILL_LEAST_SEC = 1.75;
/** The source moves on while the result stands still. */
const MOVING_CHANGE = 1.2;

/** In seconds of the clip, as every answer counts them. */
const said = ({ project }: Evidence, { fromSec, toSec }: Part) =>
    `from ${clipSecondAt(project, fromSec).toFixed(1)} to ${clipSecondAt(project, toSec - 0.01).toFixed(1)} s`;

function darkShare(light: Uint8Array, { left, top, right, bottom }: Cells, below: number): number {
    let dark = 0;

    for (let row = top; row < bottom; row++) {
        for (let column = left; column < right; column++) {
            dark += light[row * LOOK.width + column] < below ? 1 : 0;
        }
    }

    return dark / Math.max(1, (right - left) * (bottom - top));
}

/** The whole picture or one of its halves is black or so dark that a phone shows nothing. */
export function darkness(evidence: Evidence): Finding[] {
    const { frames, project } = evidence;
    const all = { left: 0, top: 0, right: LOOK.width, bottom: LOOK.height };
    const black = stretches(
        frames,
        (index) => darkShare(frames[index].light, all, BLACK_LIGHT) > 0.985,
        BLACK_LEAST_SEC
    );
    const byPart = frames.map(({ atSec, light }) => {
        const views = viewsAt(project, clipSecondAt(project, atSec));
        return partsOf(views)
            .map((view) => openPart(view, views))
            .filter((box) => box.height > 0.2)
            .map((box) => ({ box, share: darkShare(light, cellsOf(box), DARK_LIGHT) }))
            .sort((a, b) => b.share - a.share)[0];
    });
    const dark = stretches(frames, (index) => (byPart[index]?.share ?? 0) > DARK_SHARE, DARK_LEAST_SEC).filter(
        (part) => !black.some((other) => other.fromSec <= part.fromSec && other.toSec >= part.toSec)
    );
    const seconds = dark.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
    const [longest] = [...dark].sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));
    const box = longest
        ? byPart[Math.min(byPart.length - 1, Math.round(middleOf(longest) * LOOK.fps))]?.box
        : undefined;
    return [
        ...black.map(
            (part): Finding => ({
                rule: "black",
                playsSec: middleOf(part),
                toPlaysSec: part.toSec,
                sees: `The picture is black ${said(evidence, part)}`,
                weight: "stops",
                repair: {
                    say: "cuts the black part out",
                    ops: [
                        {
                            op: "cut",
                            from: clipSecondAt(project, part.fromSec),
                            to: clipSecondAt(project, part.toSec - 0.01),
                        },
                    ],
                },
            })
        ),
        ...(longest
            ? [
                  {
                      rule: "dark",
                      playsSec: middleOf(longest),
                      toPlaysSec: longest.toSec,
                      sees: `${box && box.height < 0.95 ? "A large part of the picture" : "The picture"} is so dark that a phone shows nothing there, for ${Math.round(seconds)} s in all, longest ${said(evidence, longest)}`,
                      weight: "fix" as const,
                      marks: box ? [box] : [],
                      advice: "Show the face over the whole picture there, cut the part out, or take another moment",
                  },
              ]
            : []),
    ];
}

/** The result stands still although the source moves on. */
export function standstill(evidence: Evidence): Finding[] {
    const { frames, sourceChange, project, proposals } = evidence;
    const changes = frames.map((frame, index) => (index === 0 ? 255 : changeOf(frames[index - 1].light, frame.light)));
    const meant = proposals.filter(
        (item) => item.state === "accepted" && item.ops.some((op) => op.op === "speed" && op.factor < 0.5)
    );
    return stretches(
        frames,
        (index) => {
            const source = clipSecondAt(project, frames[index].atSec);
            return changes[index] < STILL_CHANGE && (sourceChange[Math.round(source * LOOK.fps)] ?? 0) > MOVING_CHANGE;
        },
        STILL_LEAST_SEC
    )
        .filter((part) => {
            const sec = clipSecondAt(project, middleOf(part));
            return !meant.some((item) => sec >= item.atSec - 0.5 && sec <= item.toSec + 0.5);
        })
        .map((part) => ({
            rule: "frozen",
            playsSec: middleOf(part),
            toPlaysSec: part.toSec,
            sees: `The picture stands still ${said(evidence, part)} while the stream goes on`,
            weight: "stops" as const,
            advice: "Look at this part with movie(); a layer or a slow part covers the moving picture",
        }));
}

const PEOPLE: ReadonlySet<string> = new Set([LAYER_NAMES["camera-person"], LAYER_NAMES["camera-person-2"]]);
const JUMP_CHANGE = 16;
const JUMP_TIMES_SOURCE = 2.2;
const CALM_JUMPS_PER_MIN = 6;

/** The picture changes at once although the stream did not: a layout that goes to and fro. */
export function jumps(evidence: Evidence): Finding[] {
    const { frames, sourceChange, project } = evidence;
    // Somebody chose the cuts between two people.
    const meant = (project.layers?.media ?? []).flatMap(({ name, startUs = 0 }) =>
        name !== undefined && PEOPLE.has(name) ? [startUs / 1e6] : []
    );
    const found = frames.flatMap((frame, index) => {
        if (index === 0) {
            return [];
        }

        const now = clipSecondAt(project, frame.atSec);
        const before = clipSecondAt(project, frames[index - 1].atSec);
        const at = Math.round(now * LOOK.fps);
        const source = Math.max(...[at - 1, at, at + 1].map((step) => sourceChange[step] ?? 0));
        const isCut = Math.abs(now - before - STEP_SEC) > 0.3;
        const change = changeOf(frames[index - 1].light, frame.light);
        const isMeant = meant.some((atSec) => atSec >= before - STEP_SEC && atSec <= now + STEP_SEC);
        return !isCut && !isMeant && change > JUMP_CHANGE && change > source * JUMP_TIMES_SOURCE
            ? [{ atSec: frame.atSec, change }]
            : [];
    });
    const single = found.filter(({ atSec }, index) => index === 0 || atSec - found[index - 1].atSec > 0.8);
    const most = Math.max(2, (lengthOf(project) / 60) * CALM_JUMPS_PER_MIN);
    return single.length <= most
        ? []
        : [
              {
                  rule: "restless",
                  playsSec: [...single].sort((a, b) => b.change - a.change)[0].atSec,
                  sees: `The picture jumps ${single.length} times by itself (at ${single.map(({ atSec }) => clipSecondAt(project, atSec).toFixed(1)).join(", ")} s), which is restless`,
                  weight: "taste",
                  advice: "The camera cuts to and fro: look at these seconds with strip(), and give the face more room",
                  repair: steadyRepair(evidence),
              },
          ];
}

/** Less than this over a cut, and nobody sees that a piece is missing. */
const CUT_CHANGE = 6;
const CUT_ZOOM = 1.15;

/**
 * A cut in the same picture with the same size is seen as a jump: he, or the game, is suddenly somewhere else. A change
 * of size at the cut makes it read as a second shot.
 */
export function cutJumps({ frames, project }: Evidence): Finding[] {
    const clips = project.clips;
    const changesSize = (atSec: number) =>
        project.zooms.some((zoom) => Math.abs(zoom.startUs / 1e6 - atSec) < STEP_SEC) ||
        (project.layers?.media ?? []).some((layer) => Math.abs((layer.startUs ?? -1e6) / 1e6 - atSec) < STEP_SEC);
    return frames.flatMap((frame, index): Finding[] => {
        if (index === 0) {
            return [];
        }

        const now = clipSecondAt(project, frame.atSec);
        const before = clipSecondAt(project, frames[index - 1].atSec);
        const piece = clips.find(({ fromUs, toUs }) => now >= fromUs / 1e6 - 0.001 && now < toUs / 1e6);

        if (
            now - before - STEP_SEC <= 0.3 ||
            !piece ||
            changeOf(frames[index - 1].light, frame.light) < CUT_CHANGE ||
            changesSize(piece.fromUs / 1e6)
        ) {
            return [];
        }

        const from = piece.fromUs / 1e6;
        return [
            {
                rule: "jump-cut",
                playsSec: frame.atSec,
                sees: `The cut at ${from.toFixed(1)} s jumps: the same picture at the same size, and something in it is suddenly elsewhere`,
                weight: "fix",
                repair: {
                    say: "shows the piece after the cut a little larger, so that it reads as a second shot",
                    ops: [
                        {
                            op: "zoom",
                            from,
                            to: piece.toUs / 1e6,
                            scale: CUT_ZOOM,
                            target: "canvas",
                            easeInMs: 0,
                            easeOutMs: 0,
                        },
                    ],
                },
            },
        ];
    });
}

const EDGE = 0.012;
const FACE_CUT_LEAST_SEC = 2;
/** How wide a whole face is for its height, where the clip shows none in the middle of the picture. */
const LEAST_SHAPE = 0.8 * (16 / 9);
const LOST_SHARE = 0.12;
/** A head that touches the edge for so much of the clip has a hat or an ear outside, also when the face is whole. */
const SIDE_SHARE = 0.2;
const shapeOf = ({ box }: Face) => box.width / box.height;

/** The streamer's face touches the side of the picture for a while. */
export function faceAtEdge(evidence: Evidence): Finding[] {
    const { faces, project } = evidence;
    const large = (faces ?? []).filter(({ box }) => box.height > 0.1);
    const atEdge = ({ box }: Face) => box.x <= EDGE || box.x + box.width >= 1 - EDGE;
    const usual = Math.max(LEAST_SHAPE, median(large.filter((face) => !atEdge(face)).map(shapeOf)));
    // A box at the edge that is as wide as ever holds a whole face; only a narrower one has lost a part.
    const side = large.filter(atEdge);
    const cut = side.filter((face) => shapeOf(face) < usual * (1 - LOST_SHARE));
    const secondsOf = (list: readonly Face[]) => new Set(list.map(({ atSec }) => Math.floor(atSec * 2))).size / 2;
    const isCut = secondsOf(cut) >= FACE_CUT_LEAST_SEC;
    const length = lengthOf(project);

    if (!isCut && secondsOf(side) < length * SIDE_SHARE) {
        return [];
    }

    const shown = isCut ? cut : side;
    const seconds = secondsOf(shown);
    const middle = shown[shown.length >> 1];
    const steady = steadyRepair(evidence);
    return [
        {
            rule: isCut ? "face-cut" : "face-side",
            playsSec: middle.atSec,
            sees: `The face ${isCut ? "is cut" : "stands"} at the side of the picture for ${Math.round(seconds)} s of ${Math.round(length)}`,
            weight: isCut && seconds > 5 ? "fix" : "taste",
            marks: [middle.box],
            ...(steady
                ? { repair: steady }
                : {
                      advice: 'Try look({ layout: "face", dry: true }) or another layout, or trim to seconds where he sits still',
                  }),
        },
    ];
}
