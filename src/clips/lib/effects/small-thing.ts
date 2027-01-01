import { burnedCaptions } from "../burned-captions";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { Box, FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { layoutAt, middleOf, partsOf } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { textRoom } from "../place-text";
import type { ClipContext } from "../proposals";
import { SAFE_ZONE } from "../safe-zone";
import { nameMatcher } from "../viewer-names";
import { foldChat } from "../words";
import { captionsTaken } from "./acting-captions";
import { sec } from "./make";

type Line = FactOf<"screen-text">;
type Word = FactOf<"word">;

const MIN_LETTERS = 3;
/** So many words of a line have to be heard: three common words fall into any sentence. */
const MIN_HEARD = 3;
const MIN_SHARE = 0.6;
/** Two of them have to be longer than the words that every sentence has. */
const RARE_LETTERS = 5;
/** All of them fall into this time. */
const TOGETHER_SEC = 6;
/** The line is read once a second, so it can stand there a moment before and after. */
const AFTER_SEC = 1;
/** For facts of an older scan, which do not say how long a line stood there. */
const NEAR_SEC = 5;
/** As wide as the free part of the picture, so that no button of an app stands on the line. */
const CARD_WIDTH = 0.76;
const SHOWN_SEC = { min: 1.6, max: 7, before: 0.15, after: 0.5 };
/** Lines this close below each other are one paragraph, in heights of a line. */
const NEXT_LINE = 1.6;
/** The card has to make the letters this much larger than the layout shows them. */
const MIN_GAIN = 1.4;
/** A paragraph higher than this on the canvas leaves no room for the face. */
const MAX_HEIGHT = 0.3;
const MAX_LINES = 4;
/** The card grows into its place, so that the eye sees where it comes. */
const GROWTH = [
    { afterSec: 0, share: 0.6 },
    { afterSec: 0.07, share: 0.85 },
    { afterSec: 0.14, share: 0.96 },
    { afterSec: 0.22, share: 1 },
];

const PARAMS = defineParams([
    {
        id: "width",
        label: "Size of the card",
        kind: "number",
        min: 0.35,
        max: 1,
        step: 0.01,
        unit: "percent",
        default: CARD_WIDTH,
        main: true,
        part: "size",
    },
    { id: "place", label: "Place", kind: "place", default: null, main: true },
    { id: "part", label: "Which part of the picture it shows", kind: "box", of: "source", default: null, main: true },
    { id: "grow", label: "It grows into its place", kind: "switch", default: true },
    { id: "when", label: "When it shows", kind: "span", minSec: 0.6, maxSec: 20, default: null },
]);
/** Nobody's mail, phone number or account goes into the picture larger than it was. */
const PRIVATE = /@|\d[\d\s-]{7,}|\b\w+\.(?:com|cz|sk|net|tv|gg)\b/iu;

const lettersOf = (text: string) =>
    foldChat(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= MIN_LETTERS);

const sameWord = (a: string, b: string) =>
    a === b ||
    (a.length >= 5 && b.length >= 5 && a.slice(0, -1) === b.slice(0, b.length - 1)) ||
    a.slice(0, 6) === b.slice(0, 6);

interface Read {
    line: Line;
    words: Word[];
    of: number;
    inOrder: boolean;
}

/**
 * The words of a line that are heard together while the line stands on the screen. The order does not count, because
 * people tell a headline in their own words.
 */
function readAloud(line: Line, words: readonly Word[]): Read | undefined {
    const wanted = lettersOf(line.text);
    const until = (line.toSec ?? line.atSec + NEAR_SEC) + AFTER_SEC;
    const near = words.filter((word) => word.toSec > line.atSec - AFTER_SEC && word.fromSec < until);
    const hits = wanted.map((token) => near.filter((word) => lettersOf(word.text).some((own) => sameWord(own, token))));
    let best: Word[] = [];

    for (const start of hits.flat()) {
        const heard: Word[] = [];

        for (const same of hits) {
            const word = same.find(
                (item) =>
                    !heard.includes(item) && item.fromSec >= start.fromSec && item.toSec <= start.fromSec + TOGETHER_SEC
            );

            if (word) {
                heard.push(word);
            }
        }

        best = heard.length > best.length ? heard : best;
    }

    const rare = best.filter((word) => lettersOf(word.text).some((letters) => letters.length >= RARE_LETTERS));
    const enough = best.length >= MIN_HEARD && best.length / wanted.length >= MIN_SHARE && rare.length >= 2;
    const inOrder = best.every((word, index) => index === 0 || word.fromSec >= best[index - 1].fromSec);
    return enough ? { line, words: best, of: wanted.length, inOrder } : undefined;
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

/** The lines of one paragraph that he reads one after the other. */
function paragraphs(reads: readonly Read[]): Group[] {
    const groups: Group[] = [];

    for (const read of [...reads].sort((a, b) => a.line.box.y - b.line.box.y)) {
        const { box } = read.line;
        const group = groups.find(
            (item) =>
                box.y - (item.box.y + item.box.height) < box.height * NEXT_LINE &&
                Math.abs(box.x - item.box.x) < 0.05 &&
                item.reads.some((other) => Math.abs(other.words[0].fromSec - read.words[0].fromSec) < SHOWN_SEC.max)
        );

        if (group) {
            group.box = union(group.box, box);
            group.reads.push(read);
        } else {
            groups.push({ box, reads: [read] });
        }
    }

    return groups;
}

const stands = (line: Line, atSec: number) =>
    line.atSec <= atSec + AFTER_SEC && (line.toSec ?? line.atSec + NEAR_SEC) >= atSec;

/** The group with the lines right above and below it that belong to it, so that no card shows half of a headline. */
function wholeParagraph(
    box: Box,
    { box: { height }, atSec }: { box: Box; atSec: number },
    lines: readonly Line[],
    facts: FactsFile
): { box: Box; pad: number } {
    const beside = lines.filter(
        (line) =>
            stands(line, atSec) &&
            Math.abs(line.box.x - box.x) < 0.03 &&
            Math.abs(line.box.height - height) < height * 0.4
    );
    let whole = box;
    let pad = height * 0.35;

    for (let added = true; added && whole.height < height * MAX_LINES; ) {
        added = false;

        for (const line of beside) {
            const gap = Math.max(line.box.y - (whole.y + whole.height), whole.y - (line.box.y + line.box.height));

            if (gap > 0 && gap < height * 0.8) {
                whole = union(whole, line.box);
                added = true;
            }
        }
    }

    for (const line of factsOf(facts, "screen-text").filter((item) => stands(item, atSec))) {
        const gap = Math.max(line.box.y - (whole.y + whole.height), whole.y - (line.box.y + line.box.height));
        const sameColumn = line.box.x < whole.x + whole.width && whole.x < line.box.x + line.box.width;
        // Half of the way to the next line: a cut through its letters looks like a mistake.
        pad = sameColumn && gap > 0 ? Math.min(pad, gap / 2) : pad;
    }

    return { box: whole, pad };
}

/** How much larger than the source the layout shows a point of the game or of the screen; 0 where it is cut away. */
function shownScale(context: ClipContext, box: Box, atSec: number): number {
    const span = layoutAt(context.layout, atSec);
    const { source, canvas } = context;
    const middle = middleOf(box);

    const parts = partsOf(span).filter(({ part }) => !part.startsWith("camera"));

    if (partsOf(span).length > 0) {
        const shown = parts.findLast(
            ({ source: game }) => box.x >= game.x && box.x + box.width <= game.x + game.width && middle.y >= game.y
        );
        return shown ? shown.canvas.width / shown.source.width : 0;
    }

    if (span?.kind === "head") {
        // The camera follows the head, so a line of the screen beside it is mostly cut away.
        const shown = (canvas.width / canvas.height) * (source.height / source.width);
        return box.width < shown ? 1 / shown : 0;
    }

    return 1;
}

interface Group {
    box: Box;
    reads: Read[];
}

/** The part of the source that the card shows: the whole paragraph with a little air around it. */
function cropFor(group: Group, lines: readonly Line[], facts: FactsFile, { source }: ClipContext): Box {
    const [{ line }] = group.reads;
    const atSec = Math.min(...group.reads.flatMap((read) => read.words.map((word) => word.fromSec)));
    const paragraph = wholeParagraph(group.box, { box: line.box, atSec }, lines, facts);
    const pad = { x: (line.box.height * 0.7 * source.height) / source.width, y: paragraph.pad };
    const x = Math.max(0, paragraph.box.x - pad.x);
    const y = Math.max(0, paragraph.box.y - pad.y);
    return {
        x,
        y,
        width: Math.min(1 - x, paragraph.box.width + 2 * pad.x),
        height: Math.min(1 - y, paragraph.box.height + 2 * pad.y),
    };
}

/** While he reads it. The card shows the movie itself, so it stands only while the line stands there. */
function whileRead(group: Group, durationSec: number) {
    const words = group.reads.flatMap((read) => read.words);
    const first = Math.min(...words.map((word) => word.fromSec));
    const seenFrom = Math.max(...group.reads.map((read) => read.line.atSec));
    const seenTo = Math.min(...group.reads.map((read) => read.line.toSec ?? read.line.atSec + NEAR_SEC));
    const fromSec = Math.max(seenFrom, first - SHOWN_SEC.before);
    const end = Math.max(...words.map((word) => word.toSec)) + SHOWN_SEC.after;
    const toSec = Math.min(
        durationSec,
        seenTo + AFTER_SEC / 2,
        Math.max(fromSec + SHOWN_SEC.min, Math.min(end, fromSec + SHOWN_SEC.max))
    );
    return { fromSec, toSec };
}

/** The lines of the screen that somebody reads aloud, without names, numbers and the burned captions. */
function readGroups({ facts, context }: Scene): { groups: Group[]; lines: Line[] } {
    const words = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
    const captions = new Set(burnedCaptions(facts));
    const names = nameMatcher(context.viewers);
    const seen = new Map<string, Read>();
    const lines = factsOf(facts, "screen-text").filter((line) => {
        const tokens = line.text.split(/\s+/);
        const shows = tokens.some((word) => names.isName(word)) || names.isSpokenName(tokens.slice(0, 2));
        return !captions.has(line) && !shows && !PRIVATE.test(line.text);
    });

    for (const line of lines) {
        const read = readAloud(line, words);
        const key = `${lettersOf(line.text).join(" ")} ${Math.round(line.box.y * 20)}`;
        const known = seen.get(key);

        if (read && (!known || read.words.length > known.words.length)) {
            seen.set(key, read);
        }
    }

    return { groups: paragraphs([...seen.values()]), lines };
}

const readLines = defineFact<{ group: Group; crop: Box }>({
    id: "read-aloud",
    phrase: "a line on the screen is read aloud",
    none: "nobody reads a line of the screen aloud",
    find(scene) {
        const { facts, context } = scene;
        const { groups, lines } = readGroups(scene);
        return groups.map((group) => {
            const heard = group.reads.reduce((sum, read) => sum + read.words.length, 0);
            const all = group.reads.reduce((sum, read) => sum + read.of, 0);
            const during = whileRead(group, facts.durationSec);
            const first = group.reads[0].line.text.trim();
            const shown = first.length > 60 ? `${first.slice(0, 57)}...` : first;
            const does = group.reads.every((read) => read.inOrder) ? "reads" : "talks about";
            return {
                ...during,
                // Two lines can stand at one second, so the first word that is heard says which one it is.
                peakSec: Math.min(...group.reads.flatMap((read) => read.words.map((word) => word.fromSec))),
                score: Math.min(1, 0.4 + 0.45 * (heard / all) + 0.02 * heard),
                sure: 0.8,
                say: `he ${does} "${shown}" there: ${heard} of its ${all} words are heard`,
                data: { group, crop: cropFor(group, lines, facts, context) },
            };
        });
    },
});

export class SmallThing extends ClipEffect<typeof PARAMS> {
    readonly id = "small-thing";
    readonly title = "Zoom into the small thing";
    readonly about = "A line on the screen that he reads aloud stands large in the picture while he reads it.";
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.85;
    readonly limits = { perClip: { careful: 1, normal: 2, wild: 3 }, apartSec: 2, notWith: [] };
    readonly params = PARAMS;
    readonly when = readLines;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const { source, canvas } = context;
        const found = readLines.of(moment);
        const crop = own.part ?? found?.crop;

        if (!crop) {
            return refuse("nobody reads a line there, so mark the part of the picture that it has to show");
        }

        const during = own.when ?? {
            fromSec: moment.fromSec,
            toSec: found ? moment.toSec : Math.min(facts.durationSec, moment.fromSec + 3),
        };
        const height =
            (own.width * canvas.width * ((crop.height * source.height) / (crop.width * source.width))) / canvas.height;
        const before = shownScale(context, found?.group.box ?? crop, during.fromSec);
        const gain = before > 0 ? own.width / crop.width / before : Number.POSITIVE_INFINITY;
        const isAsked = own.part !== null || own.width !== CARD_WIDTH || !found;

        if (!isAsked && height > MAX_HEIGHT) {
            return refuse("the text there is too high for a card that leaves room for the face");
        }

        if (!isAsked && gain < MIN_GAIN) {
            return refuse("the layout shows it large enough already");
        }

        if (during.toSec - during.fromSec < (own.when ? 0.1 : SHOWN_SEC.min)) {
            return refuse("the line goes away too soon to be read");
        }

        const middle = own.place ?? placeOf({ height, width: own.width }, during, { facts, context }, isAsked);

        if (!middle) {
            return refuse("no card has room there without covering the face");
        }

        const box = {
            crop: { x: sec(crop.x), y: sec(crop.y), width: sec(crop.width), height: sec(crop.height) },
            x: sec(middle.x),
            y: sec(middle.y),
            width: own.width,
        };
        const larger =
            before > 0
                ? `It is ${gain.toFixed(1)} times as large as the layout shows it.`
                : "The 9:16 picture cuts it away.";
        return {
            ops: [
                {
                    op: "layerAdd",
                    kind: "video",
                    source: "movie",
                    name: "Close-up of the screen",
                    startUs: Math.round(during.fromSec * 1e6),
                    endUs: Math.round(during.toSec * 1e6),
                    ...box,
                    ...(own.grow
                        ? {
                              track: GROWTH.map(({ afterSec, share }) => ({
                                  ...box,
                                  atUs: Math.round((during.fromSec + afterSec) * 1e6),
                                  width: sec(own.width * share),
                              })),
                          }
                        : {}),
                },
            ],
            does: "Show the line of the screen large",
            note: larger,
            fromSec: during.fromSec,
            toSec: during.toSec,
            values: { place: { x: box.x, y: box.y }, part: box.crop, when: during },
        };
    }
}

/** The middle of the card where it covers no face, or the usual place when a person wants it anyway. */
function placeOf(
    card: { width: number; height: number },
    during: { fromSec: number; toSec: number },
    { facts, context }: Scene,
    insists: boolean
): { x: number; y: number } | null {
    const room = textRoom({ facts, context, taken: captionsTaken(facts, context) });
    const left = SAFE_ZONE.x + (SAFE_ZONE.width - card.width) / 2;
    const boxes = [0.62, 0.7, 0.56, 0.78, 0.5, 0.4, 0.3, 0.2].map((middle) => ({
        x: left,
        y: middle - card.height / 2,
        ...card,
    }));
    const box = room.placeBox(boxes, during) ?? (insists ? boxes[0] : null);
    return box ? { x: left + card.width / 2, y: box.y + card.height / 2 } : null;
}

export const smallThing = new SmallThing();
