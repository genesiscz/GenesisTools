import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { installedAppDrawing } from "@genesiscz/utils/macos/genesis-app";
import {
    defaultRuleContext,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    resolveTarget,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { allFonts, fontsOfLook } from "../text-fonts";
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
 * one is never drawn twice, and after an update of the app no picture shows the old drawing. A request that asks more
 * than once passes one `app` mark, so that an install in the middle of it cannot change the names.
 */
export function picturePathOf(drawing: Drawing, app = installedAppDrawing()): string {
    // An own font can be added, changed or removed under the same name, so the files that draw it are part of the name.
    const own = fontsOfLook(drawing.look).filter((family) => family.startsWith("own-"));
    const files = own.flatMap((family) =>
        allFonts()
            .filter((font) => font.family === family)
            .map((font) => font.file)
    );
    const parts = [drawing.look, sampleOf(drawing), ...(own.length ? [files] : [])];
    const content = SafeJSON.stringify(parts, { strict: true });
    const hash = new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 24);

    const isOfAWord = drawing.word !== undefined && !drawing.note && !drawing.text;

    return join(isOfAWord ? wordFolder() : folder(), `${hash}-${app ?? "none"}.png`);
}

export const missingPictures = (drawings: readonly Drawing[], app = installedAppDrawing()): Drawing[] =>
    drawings.filter((drawing) => !existsSync(picturePathOf(drawing, app)));

/** Old pictures go to the trash, as every file that a tool removes. A picture that cannot go stays. */
function discard(paths: readonly string[]): void {
    if (!paths.length) {
        return;
    }

    try {
        const config = loadRmConfig();
        const caller = rmCallerFromRuntime();
        const { cwd } = defaultRuleContext(config, caller, process.cwd());
        const targets = paths.map((path) => ({ target: resolveTarget(path, cwd), rule: "style-pictures" }));
        moveToTrash(targets, { config, caller, graceMinutes: config.grace.otherMinutes });
        kickDrainer(config);
    } catch (error) {
        logger.warn({ error, count: paths.length }, "[styles] old pictures could not be taken away; they stay");
    }
}

/** So long a picture stays that nobody of the library names: another request may have just answered with it. */
const FRESH_MS = 10 * 60_000;

/** Removes pictures of looks that no style of the library has any more. */
function forgetGonePictures(kept: readonly Drawing[], app: string | null): void {
    const wanted = new Set(kept.map((drawing) => picturePathOf(drawing, app)));

    for (const style of listStyles({ kind: "text" })) {
        if (style.kind === "text") {
            wanted.add(picturePathOf({ look: style.look, note: style.uses.includes("note") }, app));
        }
    }

    discard(
        readdirSync(folder())
            .filter((name) => name.endsWith(".png"))
            .map((name) => join(folder(), name))
            .filter((path) => !wanted.has(path) && statSync(path).mtimeMs < Date.now() - FRESH_MS)
    );
}

/** Removes the oldest pictures of words, so that a year of clips does not fill the folder. Never one of `kept`. */
function forgetOldWords(kept: ReadonlySet<string>): void {
    const drawn = readdirSync(wordFolder())
        .filter((name) => name.endsWith(".png"))
        .map((name) => join(wordFolder(), name))
        .filter((path) => !kept.has(path))
        .map((path) => ({ path, at: statSync(path).mtimeMs }))
        .sort((a, b) => b.at - a.at);

    discard(drawn.slice(Math.max(0, WORDS_KEPT - kept.size)).map(({ path }) => path));
}

/** Draws what is missing in one run of the app. Returns how many it drew. */
export async function drawPictures(
    drawings: readonly Drawing[],
    render: Render,
    signal: AbortSignal,
    app = installedAppDrawing()
): Promise<number> {
    const missing = missingPictures(drawings, app);

    if (!missing.length) {
        return 0;
    }

    mkdirSync(wordFolder(), { recursive: true });
    const run = randomUUID().slice(0, 8);
    const order = join(folder(), `order-${run}.json`);
    // The app writes beside the name, and a picture gets its name when the run is over: a run that was ended leaves no
    // half a picture that would count as drawn.
    const drawn = missing.map((drawing) => {
        const out = picturePathOf(drawing, app);
        return { drawing, out, part: `${out}.${run}.part` };
    });
    const items = drawn.map(({ drawing, part }) => ({ ...sampleOf(drawing), look: drawing.look, out: part }));
    writeFileSync(order, SafeJSON.stringify({ ...PICTURE, items }, { strict: true }));

    try {
        await render(order, signal);

        for (const { out, part } of drawn) {
            if (existsSync(part)) {
                renameSync(part, out);
            }
        }
    } finally {
        for (const { part } of drawn) {
            if (existsSync(part)) {
                unlinkSync(part);
            }
        }

        unlinkSync(order);
    }

    forgetGonePictures(drawings, app);
    forgetOldWords(
        new Set(drawings.map((drawing) => picturePathOf(drawing, app)).filter((path) => path.startsWith(wordFolder())))
    );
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
    const app = installedAppDrawing();
    // Named before the drawing: an own font that changes meanwhile would give other names than the written files.
    const named = Object.fromEntries(rows.map((row) => [row.id, picturePathOf(row.drawing, app)]));
    await drawPictures(
        rows.map((row) => row.drawing),
        render,
        signal,
        app
    );

    return named;
}
