import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Box, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { cutsLine, during, gameLines, pictureIn } from "./game-view";
import { bandsOf, clamp, type LayoutSpan } from "./layout";

/**
 * A wide banner in the game (a winner's line, an end screen) or a line of its dialogue that the crop of the game half
 * would cut. It stands whole over the game for as long as the screen text shows it, at the height where it already was.
 */

/** Text this wide and this tall is a banner; a name over a head or a corner HUD label is neither. */
const MIN_WIDTH = 0.25;
const MIN_HEIGHT = 0.05;
/** A banner stands in the middle of the game; a list or a HUD stands at a side. */
const MAX_OFF_MIDDLE = 0.2;
/** Screen text is read about once a second, so a gap of one missed reading is still the same banner. */
const GAP_SEC = 2.1;
const HOLD_AFTER_SEC = 1;
const SIDE_PAD = 0.015;
const TALL_PAD = 1.15;
/** A line that hangs over into another layout for less than this is not worth a strip that flashes. */
const MIN_STRIP_SEC = 0.6;

type Stack = Extract<LayoutSpan, { kind: "stack" }>;

export interface BannerStrip {
    fromSec: number;
    toSec: number;
    /** The part of the source that the strip shows. */
    crop: Box;
    /** The middle of the strip in the finished picture, 0..1 of the canvas from the top. */
    y: number;
}

const union = (a: Box, b: Box): Box => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return {
        x,
        y,
        width: Math.max(a.x + a.width, b.x + b.width) - x,
        height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
};

const inside = (box: Box, outer: Box) => {
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    return x >= outer.x && x <= outer.x + outer.width && y >= outer.y && y <= outer.y + outer.height;
};

export function wideBanners({
    facts,
    span,
    source,
    canvas,
}: {
    facts: FactsFile;
    span: Stack;
    source: { width: number; height: number };
    canvas: { width: number; height: number };
}): BannerStrip[] {
    const { game } = span;
    const band = bandsOf(span).game;

    // The face fills the picture, so nothing of the game shows that could be cut.
    if (band.height <= 0) {
        return [];
    }

    const cut = factsOf(facts, "screen-text")
        .filter(({ atSec, toSec, box }) => {
            const middle = box.x + box.width / 2;
            return (
                (toSec ?? atSec) >= span.fromSec &&
                atSec < span.toSec &&
                box.width >= MIN_WIDTH &&
                box.height >= MIN_HEIGHT &&
                Math.abs(middle - 0.5) <= MAX_OFF_MIDDLE &&
                !inside(box, span.webcam) &&
                (box.x < game.x - 0.005 || box.x + box.width > game.x + game.width + 0.005)
            );
        })
        .map(({ atSec, toSec = atSec, box }) => ({ fromSec: atSec, toSec: toSec + HOLD_AFTER_SEC, box }));
    const lines = during(gameLines(facts, [span.webcam]), span).filter(
        (line) =>
            cutsLine(game, line) &&
            !cut.some((banner) => banner.box === line.box) &&
            Math.min(line.toSec, span.toSec) - Math.max(line.fromSec, span.fromSec) >= MIN_STRIP_SEC
    );
    const picture = pictureIn(facts, span);
    const gameHeight = band.height * canvas.height;
    const gameTop = band.top * canvas.height;
    return [...joined(cut, span), ...joined(lines, span)].flatMap(({ fromSec, toSec, box }) => {
        const padded = Math.max(picture.x, box.x - SIDE_PAD);
        const narrow = Math.min(picture.x + picture.width, box.x + box.width + SIDE_PAD) - padded;
        // A strip fills the width of the canvas, so a tall and narrow text would grow out of the game half. It takes
        // more of the picture beside it until it fits.
        const fitting = (box.height * TALL_PAD * source.height * canvas.width) / (gameHeight * source.width);
        const width = Math.min(picture.width, Math.max(narrow, fitting));
        const left =
            width === narrow
                ? padded
                : clamp(box.x + box.width / 2 - width / 2, picture.x, picture.x + picture.width - width);
        // The strip has to be at least as tall as the cut banner under it, or that one peeks out above and below.
        const under = (box.height / game.height) * gameHeight;
        const covering = (under / canvas.width) * width * (source.width / source.height);
        const height = Math.min(1, Math.max(box.height, covering) * TALL_PAD);
        const top = clamp(box.y + box.height / 2 - height / 2, 0, 1 - height);
        const tall = ((height * source.height) / (width * source.width)) * canvas.width;
        const middle = gameTop + ((box.y + box.height / 2 - game.y) / game.height) * gameHeight;
        const y = clamp(middle, gameTop + tall / 2, gameTop + gameHeight - tall / 2) / canvas.height;
        const strip = { fromSec, toSec: Math.min(span.toSec, toSec), crop: { x: left, y: top, width, height }, y };
        // Still taller than the half: it would lie over the webcam, so this text stays cut.
        return tall <= gameHeight + 0.5 ? [strip] : [];
    });
}

type Text = Pick<BannerStrip, "fromSec" | "toSec"> & { box: Box };

/** Texts that follow each other closely share one strip. */
function joined(texts: readonly Text[], span: Stack): Text[] {
    const stretches: Text[] = [];

    for (const { fromSec: start, toSec, box } of [...texts].sort((a, b) => a.fromSec - b.fromSec)) {
        const fromSec = Math.max(start, span.fromSec);
        const last = stretches.at(-1);

        if (last && fromSec - last.toSec <= GAP_SEC - HOLD_AFTER_SEC) {
            last.toSec = Math.max(last.toSec, toSec);
            last.box = union(last.box, box);
        } else {
            stretches.push({ fromSec, toSec, box });
        }
    }

    return stretches;
}

/** The strips of one stacked scene as layers of the source movie, to lie over its game half. */
export function bannerLayers(input: Parameters<typeof wideBanners>[0]): EditOp[] {
    return wideBanners(input).map((strip) => ({
        op: "layerAdd",
        kind: "video",
        source: "movie",
        name: "Banner",
        crop: strip.crop,
        x: 0.5,
        width: 1,
        y: Math.round(strip.y * 10_000) / 10_000,
        startUs: Math.round(strip.fromSec * 1e6),
        endUs: Math.round(strip.toSec * 1e6),
    }));
}
