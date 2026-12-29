import { type Box, type FactsFile, factsOf } from "../facts";
import { matteMovieOf } from "../matte";
import { type Picture, readPictures, SIZE } from "./pictures";

/** How far around a face its cap, hair and headphones are looked for, in sizes of the face. */
const AROUND = { beside: 1.1, above: 0.9 };
/** The rows end just below the eyes: whoever leans has his shoulders beside his mouth, and they are wider than any head. */
const EYES = 0.38;
/** A column belongs to the head when this share of the rows shows the person. The end of a peak is thin. */
const COLUMN = 0.06;
const PERSON = 128;
const FPS = 5;

/** From where to where a head reaches in the cut-out of its person, 0..1 of the picture; null when nobody is there. */
export function reachOf(mask: Picture, face: Box): { x: number; width: number } | null {
    const top = Math.max(0, Math.floor((face.y - AROUND.above * face.height) * SIZE.height));
    const bottom = Math.min(SIZE.height, Math.ceil((face.y + EYES * face.height) * SIZE.height));
    const from = Math.max(0, Math.floor((face.x - AROUND.beside * face.width) * SIZE.width));
    const to = Math.min(SIZE.width, Math.ceil((face.x + (1 + AROUND.beside) * face.width) * SIZE.width));
    const isHead = (x: number) => {
        let rows = 0;

        for (let y = top; y < bottom; y++) {
            rows += mask[y * SIZE.width + x] >= PERSON ? 1 : 0;
        }

        return rows >= COLUMN * (bottom - top);
    };
    const middle = Math.floor((face.x + face.width / 2) * SIZE.width);

    if (middle < from || middle >= to || !isHead(middle)) {
        return null;
    }

    let left = middle;
    let right = middle;

    while (left > from && isHead(left - 1)) {
        left--;
    }

    while (right < to - 1 && isHead(right + 1)) {
        right++;
    }

    const share = (value: number) => Math.round((value / SIZE.width) * 10_000) / 10_000;
    return { x: share(left), width: share(right + 1 - left) };
}

/** The heads of a clip with what stands on them, read from the cut-out of the person that the scan made. */
export async function withWholeHeads(facts: FactsFile, signal?: AbortSignal): Promise<FactsFile> {
    const matte = matteMovieOf(facts.movie);
    const heads = factsOf(facts, "head");

    if (heads.length === 0 || heads.some((head) => head.whole) || !matte) {
        return facts;
    }

    const { list } = await readPictures({ movie: matte, fps: FPS, signal });
    return {
        ...facts,
        facts: facts.facts.map((fact) => {
            const mask = fact.kind === "head" ? list[Math.round(fact.atSec * FPS)] : undefined;
            const whole = fact.kind === "head" && mask ? reachOf(mask, fact.box) : null;
            return fact.kind === "head" && whole ? { ...fact, whole } : fact;
        }),
    };
}
