import { mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { clamp, gameCut } from "./crop";
import { cutoutDir } from "./cutout-scan";
import type { Box, FactsFile } from "./facts";
import { gameIn } from "./game-view";
import { loudestNear } from "./prepare/range";
import { isFull } from "./scenes/layouts";
import { type Picture, readPictures, SIZE, secondOf } from "./scenes/pictures";
import { type SceneSpan, sceneSpans } from "./scenes/spans";
import { spansNow } from "./stage-movie";
import { savedLevels } from "./trim-levels";

/** Width over height of the game half of a card. */
const ASPECT = 1.14;
const WIDTH = 540;
/** What he reacts to stands there a little before his loudest second. */
const BEFORE_SEC = 0.8;
/** So far around that second a clearer picture is looked for, and so many pictures a second are looked at. */
const REACH_SEC = 24;
const FPS = 2;
/** Of the frames beside the chosen one, the one with the most in it has the least movement in it. */
const LOOKS_SEC = [-0.15, 0, 0.15] as const;
/** Another way to choose makes every saved picture new once. */
export const GAME_RULE = 2;

type WithCamera = SceneSpan & { boxes: { camera: Box } };
const hasGame = (span: SceneSpan): span is WithCamera =>
    Boolean(span.boxes.camera) && !isFull(span.boxes.camera) && !span.paused;

const BLOCK = { width: 24, height: 18 };
/** An edge: two points beside each other differ so much. A part with so many of them shows something, and a blur has none. */
const EDGE = 14;
const LEAST_EDGES = 5;
/** The light that a picture gets when it is darker, 0..255: a street at night is a black field on a small card. */
const LIGHT = 58;
const MOST_LIFT = 1.8;

/**
 * How much a picture of the game shows, 0..1: the share of its parts in which something stands, and whether there is light
 * on it. A menu over a blurred game and a street at night both show nothing on a card of 126 points.
 */
export function lookAt(picture: Picture, crop: Box): { shows: number; light: number } {
    const left = Math.round(crop.x * SIZE.width);
    const top = Math.round(crop.y * SIZE.height);
    const right = Math.min(SIZE.width, Math.round((crop.x + crop.width) * SIZE.width));
    const bottom = Math.min(SIZE.height, Math.round((crop.y + crop.height) * SIZE.height));
    let blocks = 0;
    let full = 0;
    let light = 0;
    let points = 0;

    for (let y = top; y + BLOCK.height <= bottom; y += BLOCK.height) {
        for (let x = left; x + BLOCK.width <= right; x += BLOCK.width) {
            let edges = 0;

            for (let row = y; row < y + BLOCK.height - 1; row++) {
                for (let column = x; column < x + BLOCK.width - 1; column++) {
                    const at = row * SIZE.width + column;
                    const across = Math.abs(picture[at] - picture[at + 1]);
                    const down = Math.abs(picture[at] - picture[at + SIZE.width]);
                    edges += Math.max(across, down) >= EDGE ? 1 : 0;
                    light += picture[at];
                    points++;
                }
            }

            blocks++;
            full += edges >= LEAST_EDGES ? 1 : 0;
        }
    }

    const mean = light / Math.max(1, points);
    return { shows: (full / Math.max(1, blocks)) * clamp((mean - 12) / 60, 0.05, 1), light: mean };
}

/** The clearest second of the game that still plays in the clip, and the nearer to his loudest one the better. */
async function clearest(
    facts: FactsFile,
    { span, atSec, crop, signal }: { span: SceneSpan; atSec: number; crop: Box; signal?: AbortSignal }
): Promise<{ sec: number; light: number } | null> {
    const range = {
        fromSec: Math.max(span.fromSec, atSec - REACH_SEC),
        toSec: Math.min(span.toSec, atSec + REACH_SEC, facts.durationSec),
    };
    const kept = spansNow({ movie: facts.movie, durationSec: facts.durationSec });
    const pictures = await readPictures({ movie: facts.movie, fps: FPS, range, signal });
    const [best] = pictures.list
        .map((picture, index) => ({ sec: secondOf(pictures, index), picture }))
        .filter(({ sec }) => keptAt(kept, sec) !== undefined)
        .map(({ sec, picture }) => {
            const near = 1 / (1 + Math.abs(sec - atSec) / 12);
            const { shows, light } = lookAt(picture, crop);
            return { sec, light, score: shows * (0.5 + 0.5 * near) };
        })
        .sort((a, b) => b.score - a.score);

    if (best) {
        return best;
    }

    const sec = nearestKept(kept, span, atSec);
    return sec === null ? null : { sec, light: LIGHT };
}

type Kept = { fromSec: number; toSec: number };

const keptAt = <K extends Kept>(kept: readonly K[], sec: number): K | undefined =>
    kept.find(({ fromSec, toSec }) => sec >= fromSec && sec <= toSec);

/** The second that plays in the clip and lies in the scene, nearest to the wanted one. Null: all of the scene is cut. */
export function nearestKept(kept: readonly Kept[], span: Kept, atSec: number): number | null {
    const seconds = kept.flatMap(({ fromSec, toSec }) => {
        const from = Math.max(fromSec, span.fromSec);
        const to = Math.min(toSec, span.toSec);
        return to > from ? [clamp(atSec, from, to)] : [];
    });
    return seconds.sort((a, b) => Math.abs(a - atSec) - Math.abs(b - atSec))[0] ?? null;
}

/** Where to look for the picture: at the wanted second and around it, never outside the piece that plays. */
export function looksAt(kept: readonly Kept[], span: Kept, atSec: number): number[] {
    const piece = keptAt(kept, atSec) ?? span;
    const from = Math.max(span.fromSec, piece.fromSec);
    const to = Math.min(span.toSec, piece.toSec);
    return LOOKS_SEC.map((off) => clamp(atSec + off, from, to));
}

/** The loudest second of the clip and the scene with a game that it lies in, else the longest one. */
function placeOf(facts: FactsFile): { span: WithCamera; atSec: number } | null {
    const spans = sceneSpans({ facts }).filter(hasGame);
    const levels = savedLevels(facts.movie);
    const { durationSec } = facts;
    const loudest = loudestNear(durationSec / 2, levels ? { fromSec: 0, ...levels } : null, {
        before: durationSec,
        after: durationSec,
    });
    const span =
        spans.find((item) => loudest >= item.fromSec && loudest < item.toSec) ??
        spans.sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec))[0];
    return span ? { span, atSec: clamp(loudest - BEFORE_SEC, span.fromSec, span.toSec) } : null;
}

/**
 * One picture of the game at the best moment of the clip, without his window, for the lower half of the card. Null: he
 * fills the picture.
 */
export async function makeGameStill(facts: FactsFile, signal?: AbortSignal): Promise<string | null> {
    const place = placeOf(facts);

    if (!place) {
        return null;
    }

    const { span } = place;
    const info = await probeVideo({ input: facts.movie, hdr: "allow", signal });
    const source = { width: info.displayWidth || info.width, height: info.displayHeight || info.height };
    const seen = gameIn(facts, span, [span.boxes.camera], span.cutOut);
    const box = gameCut({ aspect: ASPECT, source, ...seen }).crop;
    const found = await clearest(facts, { ...place, crop: box, signal });

    if (!found) {
        return null;
    }

    const { sec: atSec, light } = found;
    const lift = clamp(LIGHT / Math.max(1, light), 1, MOST_LIFT);
    const { x, y, width, height } = box;
    const crop = `crop=iw*${width}:ih*${height}:iw*${x}:ih*${y},scale=${WIDTH}:-2${lift > 1.05 ? `,eq=gamma=${lift.toFixed(2)}` : ""}`;
    const dir = cutoutDir(facts.movie);
    const last = facts.durationSec - 0.2;
    mkdirSync(dir, { recursive: true });
    const made: string[] = [];

    const kept = spansNow({ movie: facts.movie, durationSec: facts.durationSec });

    for (const [index, look] of looksAt(kept, span, atSec).entries()) {
        const at = Math.min(look, last);
        const path = join(dir, `.game-${index}.jpg`);
        const picture = ["-frames:v", "1", "-vf", crop, "-q:v", "3", path];
        await runVideoCommand({
            command: ["ffmpeg", "-v", "error", "-y", "-ss", at.toFixed(2), "-i", facts.movie, ...picture],
            signal,
        });
        made.push(path);
    }

    const [best, ...others] = made.sort((a, b) => statSync(b).size - statSync(a).size);
    const path = join(dir, "game.jpg");
    renameSync(best, path);
    others.forEach(unlinkSync);
    logger.debug({ movie: facts.movie, atSec, crop }, "[clips] the game for the card of a clip");
    return path;
}
