import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { newCanvas } from "../studio/paint/canvas";
import { cardPainter } from "./card-picture";
import { type CardKind, cardKey, cardOf } from "./cards";
import { compilationDir, readCompilation } from "./store";

const USUAL_WIDTH = 640;
/** By this second the heads have come up and the words have their size. */
const STANDS_SEC = 1.5;
/** A person tries some colours and heads, and only the last pictures are asked for again. */
const KEPT = 12;

function clearOld(dir: string): void {
    const files = readdirSync(dir)
        .filter((name) => name.endsWith(".jpg"))
        .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);

    for (const { path } of files.slice(KEPT)) {
        unlinkSync(path);
    }
}

/** The intro or the end as the movie will have it, also before a build. The same card is drawn once. */
export async function cardStill({
    id,
    card: kind,
    width = USUAL_WIDTH,
}: {
    id: string;
    card: CardKind;
    width?: number;
}): Promise<{ path: string }> {
    const plan = readCompilation(id);
    const card = cardOf(plan, kind);

    if (!card) {
        throw new Error(kind === "intro" ? "This video has no intro." : "This video has no end.");
    }

    const dir = compilationDir(id, "cards");
    const path = join(dir, `${cardKey(card, plan.format)}-${width}.jpg`);

    if (!existsSync(path)) {
        const { full } = formatNamed(plan.format);
        const paint = await cardPainter(card, full);
        const canvas = newCanvas(full.width, full.height);
        paint(canvas.getContext("2d"), Math.min(STANDS_SEC, card.seconds * 0.8));
        const small = newCanvas(width, Math.round((width * full.height) / full.width));
        small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
        atomicWriteFileSync(path, small.toBuffer("image/jpeg", 90));
        clearOld(dir);
    }

    return { path };
}
