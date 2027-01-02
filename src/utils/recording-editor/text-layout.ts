import { type TextFont, textFont } from "./text-fonts";
import { rowOf, type TextLook } from "./text-look";

/**
 * Where each word of a text with a look stands, in pixels. TextCardLayout.swift does the same steps on the same numbers,
 * so an effect knows the room of a text before anything is drawn (RecorderTextLookTests holds the two together).
 */

export interface CardWord {
    text: string;
    line: number;
    /** Its left edge, from the centre of the card. */
    x: number;
    width: number;
    /** Times the letter size of the card: the word that matters most is larger, and a stacked line fills its width. */
    scale: number;
}

export interface CardLine {
    /** The line of the text as it was typed, which the look's `rows` count. */
    row: number;
    /** The line its letters stand on, below the centre of the card. */
    baseline: number;
    left: number;
    width: number;
    /** How far its letters reach above and below that line. */
    up: number;
    down: number;
}

export interface CardLayout {
    px: number;
    words: CardWord[];
    lines: CardLine[];
    /** What the letters and the box behind them cover, from the centre of the card: x to the right, y down. */
    box: { left: number; top: number; right: number; bottom: number };
}

export interface CardText {
    text: string;
    look: TextLook;
    /** The letter size before the look changes it, in pixels. */
    px: number;
    wrapPx: number;
    align?: "left" | "center" | "right";
    accent?: { word: number };
    voice?: "shout";
}

/** The least room between the letters of two lines. */
const LINE_GAP = 0.06;
/** A stacked short word grows to the width of the others up to this size. */
const STACK_MOST = 1.7;
/** A line of a stack has at least so many letters, as long as there are words. */
const STACK_LEAST = 4;
/** A card gets smaller by this much at most to keep a line whole beside its outline. Above that the line breaks. */
const EASES = 1.05;

/** A no-break space holds a number and its unit together, so it does not part two words. */
export const wordsOfText = (text: string): string[] => text.split(/[^\S\u00a0]+/u).filter(Boolean);

export function casedText(text: string, look: TextLook, row = 0): string {
    const kind = rowOf(look, row)?.case ?? look.type.case;
    return kind === "upper" ? text.toLocaleUpperCase("cs") : kind === "lower" ? text.toLocaleLowerCase("cs") : text;
}

function wordWidth({ word, font, px, spacing }: { word: string; font: TextFont; px: number; spacing: number }): number {
    const chars = Array.from(word);
    return chars.reduce((sum, char) => sum + font.width(char, px), 0) + spacing * px * Math.max(0, chars.length - 1);
}

/** The air between a word and the box of the word beside it. */
const BESIDE_BOX = 0.1;

/** A word that has a thick edge or a box of its own needs more air beside it. */
function spaceOf(look: TextLook, font: TextFont, px: number): number {
    const boxed = look.box?.around === "word" ? 2 * look.box.padX * px + 0.08 * px : 0;
    const box = Math.max(...[look.said?.box, look.accent?.box].map((own) => (own ? own.padX + BESIDE_BOX : 0))) * px;
    const edge = look.outline.reduce((sum, ring) => sum + ring.width, 0) * px;
    return Math.max(font.width(" ", px) + look.type.spacing * px + edge * 0.8, boxed, box);
}

/** One letter alone (k, s, v, z, o, u, a, i) never ends a line: Czech joins it to the next word. */
function glued(words: readonly string[]): number[][] {
    const groups: number[][] = [];

    for (const index of words.keys()) {
        const before = groups.at(-1);
        const last = before === undefined ? "" : words[before[before.length - 1]];

        if (before && /^\p{L}$/u.test(last)) {
            before.push(index);
        } else {
            groups.push([index]);
        }
    }

    return groups;
}

/** A line for each word, and one line for words that are too short to stand alone. */
function stackedLines(groups: readonly number[][], words: readonly string[]): number[][] {
    const letters = (line: readonly number[]) => line.reduce((sum, index) => sum + Array.from(words[index]).length, 0);
    return groups.reduce<number[][]>((lines, group) => {
        const last = lines.at(-1);

        if (last && (letters(last) < STACK_LEAST || letters(group) < STACK_LEAST - 1)) {
            last.push(...group);
        } else {
            lines.push([...group]);
        }

        return lines;
    }, []);
}

/** A short word such as "na" or "se" belongs to the next one. A line that ends with it costs this share of the wrap. */
const HANGING = 0.2;
/** Two ways that differ by less are the same one, so that TypeScript and Swift choose alike. */
const SAME = 0.001;

/** Lines that are as few as the width allows, and then as even as they can be. */
function brokenLines(
    groups: readonly number[][],
    words: readonly string[],
    widthOf: (words: readonly number[]) => number,
    wrap: number
): number[][] {
    const between = (start: number, end: number) => groups.slice(start, end).flat();
    let count = 0;

    for (let start = 0, end = 1; end <= groups.length; end++) {
        if (end === groups.length || widthOf(between(start, end + 1)) > wrap) {
            count++;
            start = end;
        }
    }

    const costs = Array.from({ length: count + 1 }, () => new Array<number>(groups.length + 1).fill(Infinity));
    const starts = costs.map((row) => row.map(() => 0));
    costs[0][0] = 0;

    for (let line = 1; line <= count; line++) {
        for (let end = 1; end <= groups.length; end++) {
            for (let start = end - 1; start >= 0; start--) {
                const all = between(start, end);
                const width = widthOf(all);

                if (width > wrap && start < end - 1) {
                    break;
                }

                const hangs = end < groups.length && Array.from(words[all[all.length - 1]]).length <= 2;
                const cost = costs[line - 1][start] + width ** 2 + (hangs ? (HANGING * wrap) ** 2 : 0);

                if (cost < costs[line][end] - SAME) {
                    costs[line][end] = cost;
                    starts[line][end] = start;
                }
            }
        }
    }

    const lines: number[][] = [];

    for (let line = count, end = groups.length; line > 0; line--) {
        const start = starts[line][end];
        lines.unshift(between(start, end));
        end = start;
    }

    return lines;
}

export function layoutCard({ text, look, px: asked, wrapPx, align = "center", accent, voice }: CardText): CardLayout {
    const { spacing, line: pitch } = look.type;
    const paragraphs = text
        .split(/\r\n|[\n\r]/u)
        .filter((line) => line.trim() !== "")
        .map((line, row) => wordsOfText(casedText(line, look, row)));
    const words = paragraphs.flat();
    const rows = paragraphs.map((_, row) => {
        const own = rowOf(look, row);
        const { font, weight, italic } = look.type;
        return {
            size: own?.size ?? 1,
            font: textFont({ font: own?.font ?? font, weight: own?.weight ?? weight, italic }),
        };
    });
    const rowAt = paragraphs.flatMap((paragraph, row) => paragraph.map(() => row));
    const accentSize = look.accent?.size ?? 1;
    const px = asked * look.type.size * (voice === "shout" ? (look.shout?.size ?? 1) : 1);
    const bars = barRoom(look, "left") + barRoom(look, "right");
    const wrap = Math.max(px, wrapPx - (2 * reachBeyond(look).x + bars) * px);
    // An outline lies beside the letters. It makes a line that just fits a little smaller, and never breaks it.
    const letters = Math.max(px, wrapPx - (2 * padBeside(look) + bars) * px);
    const breaksAt = Math.min(letters, wrap * EASES);
    // Boxes of two lines touch at most, and rows stand on each other.
    const boxed = look.box !== undefined && look.box.around !== "text";
    const boxedPad = boxed ? 2 * (look.box?.padY ?? 0) + barRoom(look, "top") + barRoom(look, "bottom") : 0;
    const lineGap = look.rows && boxed ? 0 : LINE_GAP;
    const scales = words.map((_, index) => rows[rowAt[index]].size * (accent?.word === index ? accentSize : 1));
    const spaces = rows.map(({ font, size }) => spaceOf(look, font, px * size));
    const widths = words.map((word, index) =>
        wordWidth({ word, font: rows[rowAt[index]].font, px: px * scales[index], spacing })
    );
    // While a word grows the others give way, so a line has room for its widest word at its largest (TextCard.swift).
    const grows = Math.max(0, (look.said?.size ?? 1) - 1);
    const growthOf = (line: readonly number[]) => grows * Math.max(...line.map((index) => widths[index]));
    const widthOf = (line: readonly number[]) =>
        line.reduce((sum, index) => sum + widths[index], 0) +
        spaces[rowAt[line[0]]] * (line.length - 1) +
        growthOf(line);
    let first = 0;
    const lines = paragraphs.flatMap((paragraph) => {
        const groups = glued(paragraph).map((group) => group.map((index) => index + first));
        first += paragraph.length;
        return look.card.stack ? stackedLines(groups, words) : brokenLines(groups, words, widthOf, breaksAt);
    });
    const widest = Math.max(0, ...lines.map(widthOf));
    // No word is broken, so one that is wider than its room makes all of them smaller.
    const shrink = widest > wrap ? wrap / widest : 1;
    const grown = lines.map((line) => (look.card.stack ? Math.min(STACK_MOST, widest / widthOf(line)) : 1));
    const rowOn = (at: number) => rowAt[lines[at][0]];
    const reach = (line: readonly number[], of: (char: string) => number, at: number) =>
        Math.max(0, ...line.map((index) => Math.max(0, ...Array.from(words[index], of)) * scales[index])) *
        px *
        grown[at] *
        shrink;
    const placedLines: CardLine[] = [];
    const placedWords: CardWord[] = [];
    const cap = (at: number) =>
        rows[rowOn(at)].font.capHeight *
        px *
        grown[at] *
        shrink *
        Math.max(rows[rowOn(at)].size, ...lines[at].map((index) => scales[index]));

    for (const [at, line] of lines.entries()) {
        const row = rowOn(at);
        const { font, size } = rows[row];
        const up = Math.max(cap(at), reach(line, font.top, at));
        const down = reach(line, font.bottom, at);
        const before = placedLines.at(-1);
        const width = widthOf(line) * grown[at] * shrink;
        const left =
            align === "left" ? -widest * shrink * 0.5 : align === "right" ? widest * shrink * 0.5 - width : -width / 2;
        placedLines.push({
            row,
            baseline: before
                ? before.baseline +
                  Math.max(
                      pitch * size * px * shrink * grown[at],
                      before.down +
                          up +
                          (lineGap + boxedPad) * px * shrink +
                          (grows * Math.max(before.up + before.down, up + down)) / 2
                  )
                : 0,
            left,
            width,
            up,
            down,
        });
        let x = left + (growthOf(line) / 2) * grown[at] * shrink;

        for (const index of line) {
            const own = widths[index] * grown[at] * shrink;
            placedWords.push({ text: words[index], line: at, x, width: own, scale: scales[index] * grown[at] });
            x += own + spaces[row] * grown[at] * shrink;
        }
    }

    // The card is centred between the capitals of its first line and the foot of its last, so an accent or a "g" never
    // moves the line that a reader's eye follows.
    const last = placedLines.at(-1);
    const middle = last ? (last.baseline - cap(0)) / 2 : 0;

    for (const line of placedLines) {
        line.baseline -= middle;
    }

    return { px: px * shrink, words: placedWords, lines: placedLines, box: coveredBox(look, px * shrink, placedLines) };
}

/** The room that the bar of a box takes on this side, in shares of the letter size. */
function barRoom(look: TextLook, side: NonNullable<NonNullable<TextLook["box"]>["bar"]>["side"]): number {
    const bar = look.box?.bar;
    return bar?.side === side ? bar.width : 0;
}

/** The room that a box keeps beside the letters, in shares of the letter size. */
function padBeside(look: TextLook): number {
    return Math.max(0, look.box?.padX ?? 0, look.said?.box?.padX ?? 0, look.accent?.box?.padX ?? 0);
}

/** How far the outline, or a box with its edge, reaches beyond the letters, in shares of the letter size. */
function reachBeyond(look: TextLook): { x: number; y: number } {
    const outline = look.outline.reduce((sum, ring) => sum + ring.width, 0);
    const boxes = [look.box, look.said?.box, look.accent?.box].filter((box) => box !== undefined);
    const edge = (box: (typeof boxes)[number]) => box.edge?.width ?? 0;
    return {
        x: Math.max(outline, ...boxes.map((box) => box.padX + edge(box))),
        y: Math.max(outline, ...boxes.map((box) => box.padY + edge(box))),
    };
}

/** The letters with their outline, or the box behind them, whichever is larger. */
function coveredBox(look: TextLook, px: number, lines: readonly CardLine[]): CardLayout["box"] {
    const beyond = reachBeyond(look);
    const padX = beyond.x * px;
    const padY = beyond.y * px;
    const flat = {
        left: Math.min(0, ...lines.map((line) => line.left)) - padX - barRoom(look, "left") * px,
        right: Math.max(0, ...lines.map((line) => line.left + line.width)) + padX + barRoom(look, "right") * px,
        top: Math.min(0, ...lines.map((line) => line.baseline - line.up)) - padY - barRoom(look, "top") * px,
        bottom: Math.max(0, ...lines.map((line) => line.baseline + line.down)) + padY + barRoom(look, "bottom") * px,
    };
    const turn = Math.abs(look.card.turn) * (Math.PI / 180);

    if (turn === 0) {
        return flat;
    }

    const more = {
        x: ((flat.bottom - flat.top) * Math.sin(turn)) / 2,
        y: ((flat.right - flat.left) * Math.sin(turn)) / 2,
    };
    return {
        left: flat.left - more.x,
        right: flat.right + more.x,
        top: flat.top - more.y,
        bottom: flat.bottom + more.y,
    };
}

/**
 * The part of the canvas that a text with a look covers when its centre is at `x`, `y` (0..1), in pixels from the top
 * left. The renderer moves one that reaches past the edge back inside; this one stays where it was asked for.
 */
export function cardBox(
    note: {
        text: string;
        look: TextLook;
        size: number;
        x: number;
        y: number;
        block?: { width?: number; align?: CardText["align"] };
        accent?: { word: number };
        voice?: CardText["voice"];
    },
    canvas: { width: number; height: number }
): CardLayout["box"] {
    const block = canvas.width * Math.min(0.95, Math.max(0.15, note.block?.width ?? 0.8));
    const align = note.block?.align ?? "center";
    const { box } = layoutCard({
        text: note.text,
        look: note.look,
        px: Math.max(8, note.size * Math.min(canvas.width, canvas.height)),
        wrapPx: block,
        align,
        accent: note.accent,
        voice: note.voice,
    });
    const middle = {
        left: note.x * canvas.width - block / 2 - box.left,
        center: note.x * canvas.width,
        right: note.x * canvas.width + block / 2 - box.right,
    }[align];
    const y = note.y * canvas.height;
    return { left: middle + box.left, top: y + box.top, right: middle + box.right, bottom: y + box.bottom };
}
