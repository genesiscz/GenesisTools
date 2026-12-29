import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import type { DrawnFrame } from "./drawing";
import { drawingNamed } from "./drawings";
import { cutMovie, drawMovie, type Paint, PICTURE } from "./encode";
import { FPS } from "./layout";
import { newCanvas, readyToPaint } from "./paint/canvas";
import { mixed, spring } from "./paint/motion";
import type { MOVES, See, StudioVideo } from "./types";

type Move = (typeof MOVES)[number];

/** Everything that decides how a shot looks. Two shots with the same key are the same file. */
export interface ShotPlan {
    see: See;
    frames: number;
    colors: readonly string[];
    language: string;
    /** The found pictures of the video by their id. */
    found: StudioVideo["found"];
    /** The made picture or the made movement; null for the other kinds. */
    made: { path: string; sha: string } | null;
    /** The pages of the video, for a picture that names them. */
    sources: readonly string[];
    /** When each word of the sentence begins, in seconds of this shot. A word before the shot is below 0. */
    words: readonly number[];
}

/** A change of the code of a drawing makes its parts new. Read once in a process. */
let drawingCode: string | undefined;

function codeKey(): string {
    if (!drawingCode) {
        const here = moduleDir(import.meta);
        const files = ["drawings", "paint", "scenes"].flatMap((folder) =>
            readdirSync(join(here, folder), { recursive: true }).map((name) => join(here, folder, String(name)))
        );
        const code = [join(here, "drawing.ts"), join(here, "shots.ts"), join(here, "encode.ts"), ...files].filter(
            (path) => path.endsWith(".ts") && !path.endsWith(".test.ts")
        );
        drawingCode = hashOf(code.sort().map((path) => readFileSync(path, "utf8")));
    }

    return drawingCode;
}

export const picturesOf = (see: See): string[] =>
    see.from === "found" ? [see.picture] : see.from === "drawing" ? drawingNamed(see.drawing).pictures(see.values) : [];

export function shotKey({ see, frames, colors, language, found, made, sources, words }: ShotPlan): string {
    const drawing = see.from === "drawing" ? { ...see, is: drawingNamed(see.drawing) } : null;
    const files = picturesOf(see).map((id) => found.find((item) => item.id === id)?.file.sha ?? id);
    const movie = see.from === "movie" ? see.sha : null;
    return hashOf({
        see,
        frames,
        colors,
        language,
        files,
        made: made?.sha,
        movie,
        sources: drawing?.is.namesSources(drawing.values) ? sources : undefined,
        // On whole frames: a word that comes a hundredth of a second later makes no other picture.
        words: drawing?.is.heardWords(drawing.values).map((index) => Math.round((words[index] ?? 0) * FPS)),
        code: codeKey(),
        fps: FPS,
        ...PICTURE,
    });
}

/** The picture larger than the frame by this much, so that it can move without an empty edge. */
const ROOM = 1.18;

/** How large a picture stands while it pans. */
const PAN_ZOOM = 0.95;

/** How far a picture pans to each side: never past what is left of it at the size in which it pans. */
export const panSideOf = (scaledWidth: number, width: number): number =>
    Math.max(0, Math.min((scaledWidth * PAN_ZOOM - width) / 2, width * 0.3));

/** A still picture that travels: fast at first and then calm, as a hand moves a camera. */
function moving(image: Image, move: Move, seconds: number): Paint {
    const { width, height } = PICTURE;
    const cover = Math.max(width / image.width, height / image.height) * ROOM;
    const wide = Math.min(image.width * cover, width * 1.9);
    // Scaled once. A photo of 12 megapixels for every frame would take ten times as long.
    const scaled = newCanvas(Math.round(wide), Math.round(image.height * cover));
    const cut = wide / cover;
    scaled
        .getContext("2d")
        .drawImage(image, (image.width - cut) / 2, 0, cut, image.height, 0, 0, scaled.width, scaled.height);
    const side = panSideOf(scaled.width, width);
    return (context, at) => {
        const share = 1 - (1 - Math.min(1, at / seconds)) ** 1.6;
        const enter = mixed(0.06, 0, spring(at + 0.05, { hz: 1.8, damp: 0.6 }));
        const zoom =
            { in: mixed(0.86, 1, share), out: mixed(1, 0.86, share), left: PAN_ZOOM, right: PAN_ZOOM, still: 0.93 }[
                move
            ] + enter;
        const x = { left: mixed(side, -side, share), right: mixed(-side, side, share), in: 0, out: 0, still: 0 }[move];
        const y = mixed(14, -14, share);
        context.drawImage(
            scaled,
            width / 2 - (scaled.width * zoom) / 2 + x,
            height / 2 - (scaled.height * zoom) / 2 + y,
            scaled.width * zoom,
            scaled.height * zoom
        );
    };
}

async function painterOf(plan: ShotPlan): Promise<Paint> {
    const { see, frames, colors, language, found, made, sources, words } = plan;
    const { loadImage } = await readyToPaint();
    const seconds = frames / FPS;
    const load = async (id: string): Promise<Image> => {
        const item = found.find((picture) => picture.id === id);

        if (!item) {
            throw new Error(
                `The video has no found picture ${id}. Take one in with: ${toolCommand("clips studio find")}`
            );
        }

        return loadImage(item.file.path);
    };

    switch (see.from) {
        case "found":
            return moving(await load(see.picture), see.move, seconds);
        case "made":
            return moving(await loadImage(made?.path ?? ""), see.move, seconds);
        case "drawing": {
            const drawing = drawingNamed(see.drawing);
            const pictures = new Map<string, Image | Canvas>(
                await Promise.all(drawing.pictures(see.values).map(async (id) => [id, await load(id)] as const))
            );
            const picture = (id: string) => {
                const known = pictures.get(id);

                if (!known) {
                    throw new Error(
                        `The drawing ${see.drawing} uses the picture ${id} and does not name it in pictures()`
                    );
                }

                return known;
            };
            return (context: SKRSContext2D, at: number) => {
                const frame: DrawnFrame = { at, seconds, ...PICTURE, colors, language, picture, sources, words };
                drawing.draw(context, frame, see.values);
            };
        }
        default:
            throw new Error(`A shot from "${see.from}" is a movie and is not drawn`);
    }
}

export interface RenderedShot {
    path: string;
    /** False: it was there already. */
    isNew: boolean;
}

/** The silent part of one shot. It is drawn only when no file with its key is there. */
export async function renderShot({
    plan,
    dir,
    signal,
}: {
    plan: ShotPlan;
    dir: string;
    signal?: AbortSignal;
}): Promise<RenderedShot> {
    const path = join(dir, `${shotKey(plan)}.mp4`);

    if (existsSync(path)) {
        return { path, isNew: false };
    }

    const { see, frames, made } = plan;

    if (see.from === "movie" || see.from === "motion") {
        const from = see.from === "movie" ? see.path : made?.path;

        if (!from) {
            throw new Error("The movement of this shot is not made yet");
        }

        await cutMovie({ from, fromSec: see.from === "movie" ? see.fromSec : 0, frames, path, signal });
    } else {
        await drawMovie({ path, frames, paint: await painterOf(plan), signal });
    }

    return { path, isNew: true };
}

/** One picture of a shot, for a look before anything is built. A movie has none until its part is cut. */
export async function shotStill({
    plan,
    atSec,
    width = 360,
}: {
    plan: ShotPlan;
    atSec: number;
    width?: number;
}): Promise<Uint8Array> {
    const paint = await painterOf(plan);
    const canvas = newCanvas(PICTURE.width, PICTURE.height);
    paint(canvas.getContext("2d"), Math.min(atSec, plan.frames / FPS));
    const small = newCanvas(width, Math.round((width * PICTURE.height) / PICTURE.width));
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
    return small.toBuffer("image/jpeg", 88);
}
