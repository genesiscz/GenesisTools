import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type Clip, knownClip } from "../clip";
import { faceSecOf } from "../cover";
import { factsOf, readFacts } from "../facts";
import { contentOf } from "../studio/made-files";
import { newCanvas, readyToPaint } from "../studio/paint/canvas";
import { headPicture } from "./cards";
import { compilationDir, readCompilation } from "./store";
import { THUMBNAIL_LOOKS, thumbnailLook } from "./thumbnail-looks";
import { type Compilation, type Entry, MOST_HEADS, type Thumbnail } from "./types";

/**
 * The picture that stands for a video on YouTube: a still of one clip, the cut-out head of a streamer and fat words,
 * drawn as the cards are. Three are proposed, and every part of the chosen one can be changed.
 */

export const THUMBNAIL = { width: 1280, height: 720 };
/** Raise it when a thumbnail is drawn in another way. */
const RENDERER = 1;
const MOST_WORDS = 6;
const PROPOSALS = 3;
/** A person tries words, colours and frames, and only the last pictures are asked for again. */
const KEPT = 24;

/** The colours a person picks from. */
export const THUMBNAIL_COLORS = ["#FFD23F", "#FF86BB", "#66DDD0", "#7C5CFF", "#FF5A36", "#7BE04E", "#FFFFFF"];

export interface ThumbnailEntry {
    entry: string;
    clipId: string;
    /** The clip as a person calls it. */
    title: string;
    durationSec: number;
    hasHead: boolean;
}

export interface DrawnThumbnail {
    path: string;
    choice: Thumbnail;
}

const clipOf = (entry: Entry): Clip | null => {
    const clip = knownClip(entry.clipId);
    return clip && existsSync(clip.movie) ? clip : null;
};

/** A second of the clip that is worth a picture: the loudest moment, else where a face is seen, else after a third. */
export function strongSecond(clip: Clip, trim: Entry["trim"]): number {
    const inside = (sec: number) => !trim || (sec >= trim.fromSec && sec <= trim.toSec);
    const facts = readFacts(clip.movie);
    const loud = facts
        ? factsOf(facts, "loudness")
              .filter(({ atSec }) => inside(atSec))
              .sort((one, other) => other.z - one.z)[0]
        : undefined;
    const face = facts ? faceSecOf(clip.movie, facts) : null;
    const whole = trim ?? { fromSec: 0, toSec: clip.durationSec ?? 3 };
    const usual = whole.fromSec + (whole.toSec - whole.fromSec) * 0.4;
    const sec = loud?.atSec ?? (face !== null && inside(face) ? face : usual);
    return Math.round(sec * 10) / 10;
}

export const thumbnailWords = (title: string): string =>
    title.split(/\s+/u).filter(Boolean).slice(0, MOST_WORDS).join(" ");

export function thumbnailEntries(compilation: Compilation, names: ReadonlyMap<string, string>): ThumbnailEntry[] {
    return compilation.entries.flatMap((entry) => {
        const clip = clipOf(entry);
        return clip
            ? [
                  {
                      entry: entry.id,
                      clipId: clip.id,
                      title: names.get(entry.id) ?? clip.title,
                      durationSec: clip.durationSec ?? 0,
                      hasHead: headPicture(clip.id) !== null,
                  },
              ]
            : [];
    });
}

/**
 * Three to choose from: another look and another clip where there is one. The first one says the title of the video, the
 * others what their own clip is about, so no words stand on a picture of something else. Clips with a head come first.
 */
export function proposals(
    compilation: Compilation,
    { title, ofEntry }: { title: string; ofEntry: ReadonlyMap<string, string> }
): Thumbnail[] {
    const entries = thumbnailEntries(compilation, new Map());
    const ranked = [...entries].sort((one, other) => Number(other.hasHead) - Number(one.hasHead));

    if (ranked.length === 0) {
        return [];
    }

    return Array.from({ length: PROPOSALS }, (_, index): Thumbnail => {
        const { entry, clipId, hasHead } = ranked[index % ranked.length];
        const stored = compilation.entries.find(({ id }) => id === entry);
        const clip = knownClip(clipId);
        return {
            entry,
            atSec: stored && clip ? strongSecond(clip, stored.trim) : 0,
            text: thumbnailWords(index === 0 ? title : (ofEntry.get(entry) ?? title)),
            look: THUMBNAIL_LOOKS[index % THUMBNAIL_LOOKS.length].id,
            heads: hasHead ? [clipId] : [],
        };
    });
}

async function stillOf(movie: string, atSec: number, dir: string): Promise<string> {
    const { size, mtimeMs } = statSync(movie);
    const path = join(dir, `still-${hashOf([movie, size, Math.round(mtimeMs), atSec]).slice(0, 20)}.png`);

    if (!existsSync(path)) {
        const part = `${path}.part.png`;
        await runVideoCommand({
            command: [
                ...["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", String(atSec), "-i", movie],
                ...["-frames:v", "1", "-vf", `scale=${THUMBNAIL.width}:-2`, part],
            ],
        });

        if (!existsSync(part)) {
            throw new Error(`There is no picture at ${atSec} s of that clip`);
        }

        atomicWriteFileSync(path, Buffer.from(await Bun.file(part).arrayBuffer()));
        unlinkSync(part);
    }

    return path;
}

function clearOld(dir: string): void {
    const files = readdirSync(dir)
        .filter((name) => name.endsWith(".jpg") || name.endsWith(".png"))
        .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);

    for (const { path } of files.slice(KEPT)) {
        unlinkSync(path);
    }
}

/** Draws one choice at the size that YouTube takes, and answers the file. The same choice is drawn once. */
export async function thumbnailPicture(id: string, choice: Thumbnail): Promise<DrawnThumbnail> {
    const compilation = readCompilation(id);
    const entry = compilation.entries.find((item) => item.id === choice.entry);
    const clip = entry && clipOf(entry);

    if (!clip) {
        throw new Error("That clip is not in the video any more, or its movie is gone. Choose another one.");
    }

    const look = thumbnailLook(choice.look);
    const chosen = (choice.heads ?? [clip.id]).slice(0, MOST_HEADS).flatMap((clipId) => headPicture(clipId) ?? []);
    const color = choice.color ?? look.color;
    const dir = compilationDir(id, "thumbnails");
    mkdirSync(dir, { recursive: true });
    const still = await stillOf(clip.movie, choice.atSec, dir);
    const key = hashOf([RENDERER, choice.look, color, choice.text, contentOf(still), chosen.map(contentOf)]);
    const path = join(dir, `${key.slice(0, 24)}.jpg`);

    if (!existsSync(path)) {
        const { loadImage } = await readyToPaint();
        const canvas = newCanvas(THUMBNAIL.width, THUMBNAIL.height);
        look.draw(canvas.getContext("2d"), {
            frame: await loadImage(still),
            heads: await Promise.all(chosen.map((head) => loadImage(head))),
            words: choice.text,
            color,
            ...THUMBNAIL,
        });
        atomicWriteFileSync(path, canvas.toBuffer("image/jpeg", 92));
        clearOld(dir);
    }

    return { path, choice };
}
