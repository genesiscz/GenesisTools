import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { installedAppDrawing } from "@genesiscz/utils/macos/genesis-app";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { TextLook } from "../text-look";
import { getStyle, listStyles } from "./store";

/**
 * A picture of each text style, with clear ground, so that a list of them can stand on any colour. A transition has no
 * picture yet: the app's looks face draws letters only.
 */

/** Draws the pictures of one order file, in one run of the app. */
export type Render = (orderPath: string, signal: AbortSignal) => Promise<void>;

/** The letters are as large as the room lets them be: a list shows such a picture about 78 points wide. */
const PICTURE = { width: 480, height: 240, size: 0.5 };
/** One word, with the hook and the ring that a font for Czech has to have. */
const WORD = "Můžeš";
/** A note has a name and a second line. */
const NOTE = { text: "Alice\nstreamer-a", said: 0 };

export interface Drawing {
    look: TextLook;
    /** A note is shown with two lines. */
    note?: boolean;
    /** Words in place of the sample. */
    text?: string;
    /** One word of what the person works on, in place of the fixed one. A note keeps its name and its line. */
    word?: string;
}

const folder = () => toolDataDir("styles", "pictures");
/** Pictures with a word of a person's own. Another word comes with every clip, so only the newest ones stay. */
const wordFolder = () => toolDataDir("styles", "pictures", "words");
const WORDS_KEPT = 300;

const sampleOf = ({ look, note, text, word = WORD }: Drawing) => {
    if (text) {
        return { text, said: 0 };
    }

    if (note) {
        return NOTE;
    }

    return { text: word, said: isKnownByTheSaidWord(look) ? 0 : 1 };
};

/** A style whose letters are plain is known by its word at the moment when it is said. Any other one shows the word at rest. */
const isKnownByTheSaidWord = ({ fill, said }: TextLook) =>
    said?.box !== undefined ||
    (said?.fill !== undefined && !said.keep && !fill.to && fill.color.toUpperCase() === "#FFFFFF");

/**
 * The name is made of the look, the words and the app that draws them: a changed style gets another picture, an unchanged
 * one is never drawn twice, and after an update of the app no picture shows the old drawing.
 */
export function picturePathOf(drawing: Drawing): string {
    const content = SafeJSON.stringify([drawing.look, sampleOf(drawing)], { strict: true });
    const hash = new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 24);

    const isOfAWord = drawing.word !== undefined && !drawing.note && !drawing.text;

    return join(isOfAWord ? wordFolder() : folder(), `${hash}-${installedAppDrawing() ?? "none"}.png`);
}

export const missingPictures = (drawings: readonly Drawing[]): Drawing[] =>
    drawings.filter((drawing) => !existsSync(picturePathOf(drawing)));

/** Removes pictures of looks that no style of the library has any more. */
function forgetGonePictures(kept: readonly Drawing[]): void {
    const wanted = new Set([...kept.map(picturePathOf)]);

    for (const style of listStyles({ kind: "text" })) {
        if (style.kind === "text") {
            wanted.add(picturePathOf({ look: style.look, note: style.uses.includes("note") }));
        }
    }

    for (const name of readdirSync(folder())) {
        const path = join(folder(), name);

        if (name.endsWith(".png") && !wanted.has(path)) {
            unlinkSync(path);
        }
    }
}

/** Removes the oldest pictures of words, so that a year of clips does not fill the folder. */
function forgetOldWords(): void {
    const drawn = readdirSync(wordFolder())
        .map((name) => join(wordFolder(), name))
        .map((path) => ({ path, at: statSync(path).mtimeMs }))
        .sort((a, b) => b.at - a.at);

    for (const { path } of drawn.slice(WORDS_KEPT)) {
        unlinkSync(path);
    }
}

/** Draws what is missing in one run of the app. Returns how many it drew. */
export async function drawPictures(drawings: readonly Drawing[], render: Render, signal: AbortSignal): Promise<number> {
    const missing = missingPictures(drawings);

    if (!missing.length) {
        return 0;
    }

    mkdirSync(wordFolder(), { recursive: true });
    const order = join(folder(), `order-${randomUUID().slice(0, 8)}.json`);
    const items = missing.map((drawing) => ({
        ...sampleOf(drawing),
        look: drawing.look,
        out: picturePathOf(drawing),
    }));
    writeFileSync(order, SafeJSON.stringify({ ...PICTURE, items }, { strict: true }));

    try {
        await render(order, signal);
    } finally {
        unlinkSync(order);
    }

    forgetGonePictures(drawings);
    forgetOldWords();
    return missing.length;
}

/** The picture of each named text style, drawn when it is not there yet: with the fixed word, or with `word`. */
export async function stylePictures({
    ids,
    render,
    signal,
    word,
}: {
    ids: readonly string[];
    render: Render;
    signal: AbortSignal;
    word?: string;
}): Promise<Record<string, string>> {
    const rows = ids.flatMap((id) => {
        const style = getStyle(id);

        if (!style) {
            throw new Error(`No style "${id}".`);
        }

        if (style.kind !== "text") {
            return [];
        }

        return [{ id, drawing: { look: style.look, note: style.uses.includes("note"), ...(word ? { word } : {}) } }];
    });
    await drawPictures(
        rows.map((row) => row.drawing),
        render,
        signal
    );

    return Object.fromEntries(rows.map((row) => [row.id, picturePathOf(row.drawing)]));
}
