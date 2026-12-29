import {
    type LineMatcher,
    maskPrivate,
    matchBox,
    privateMatcher,
} from "@genesiscz/utils/recording-editor/private-data";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type Box, type FactsFile, factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { foldChat } from "../words";
import { sec } from "./make";

const PARAMS = defineParams([
    {
        id: "style",
        label: "How it is hidden",
        kind: "choice",
        options: [
            { id: "blur", title: "Blur" },
            { id: "pixelate", title: "Squares" },
            { id: "black", title: "Black box" },
        ],
        default: "blur",
        main: true,
    },
    {
        id: "words",
        label: "Hide this text too",
        kind: "text",
        maxChars: 300,
        default: null,
        main: true,
        help: "Write commas between them.",
    },
    { id: "area", label: "Hide this part of the picture too", kind: "box", of: "source", default: null, main: true },
    {
        id: "when",
        label: "When that part is hidden",
        kind: "span",
        minSec: 0.1,
        maxSec: 600,
        default: null,
        after: "area",
    },
    {
        id: "room",
        label: "Room around each text",
        kind: "number",
        min: 0,
        max: 0.05,
        step: 0.001,
        unit: "percent",
        default: 0,
    },
]);

/** Kinds that the recorder's own list does not know: a licence plate and a postal address, Czech and Slovak shapes. */
const CLIP_ONLY: ReadonlyArray<{ label: string; pattern: RegExp }> = [
    // Czech plates are "1AB 2345", Slovak ones "BA 123 CD".
    { label: "Licence plate", pattern: /\b[0-9][A-Z][A-Z0-9] [0-9]{4}\b/g },
    { label: "Licence plate", pattern: /\b[A-Z]{2}[ -][0-9]{3}[ -]?[A-Z]{2}\b/g },
    // A postal code with the town behind it, a street word with a number, or "Name 12/3".
    { label: "Address", pattern: /\b[0-9]{3} [0-9]{2} \p{Lu}\p{Ll}{2,}/gu },
    {
        label: "Address",
        pattern:
            /(?:ul\.|ulice|ulica|nám\.|náměstí|námestie|třída|tř\.) \p{Lu}[\p{L} .]{2,30}? [0-9]{1,4}(?:\/[0-9]{1,4})?/gu,
    },
    { label: "Address", pattern: /(?<![\p{L}\p{N}_])\p{Lu}\p{Ll}{3,} [0-9]{2,4}\/[0-9]{1,3}\b/gu },
    { label: "Address", pattern: /\b[0-9]{1,5} (?:\p{Lu}\p{Ll}+ ){1,3}(?:Street|Road|Avenue|Lane|Drive)\b/gu },
];

export const clipPrivateMatcher: LineMatcher = (text) => {
    const found = privateMatcher()(text);

    for (const { label, pattern } of CLIP_ONLY) {
        for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
            const start = match.index ?? 0;
            const end = start + match[0].length;

            if (!found.some((other) => start < other.end && end > other.start)) {
                found.push({ kind: "text", label, value: match[0], start, end });
            }
        }
    }

    return found;
};

/** A line that shares less than this of its letter pairs with the old one is other text, not a misread of it. */
const OTHER_TEXT = 0.3;

interface Hidden {
    label: string;
    value: string;
    fromSec: number;
    toSec: number;
    box: Box;
}

const pairsOf = (text: string) =>
    new Set([...text.toLowerCase()].slice(1).map((letter, i) => text.toLowerCase()[i] + letter));

function sharedPairs(a: string, b: string): number {
    const one = pairsOf(a);
    const two = pairsOf(b);
    const both = [...one].filter((pair) => two.has(pair)).length;
    return (2 * both) / Math.max(1, one.size + two.size);
}

/**
 * The text sensor writes a line when it first shows, and not again while it stays. So a value is hidden from then on,
 * until other text shows in its place, or to the end: a blur that stays too long hides nothing that matters.
 */
function hiddenIn(facts: FactsFile, aspect: number, typed: readonly string[] = []): Hidden[] {
    const lines = factsOf(facts, "screen-text").sort((a, b) => a.atSec - b.atSec);
    const found: Hidden[] = [];

    for (const [index, line] of lines.entries()) {
        const matches = [...clipPrivateMatcher(line.text), ...typedIn(line.text, typed)];

        // Only a line with something to hide asks when other text took its place.
        if (matches.length === 0) {
            continue;
        }

        let toSec = facts.durationSec;

        for (let next = index + 1; next < lines.length; next++) {
            const later = lines[next];

            if (
                later.atSec > line.atSec &&
                covered(line.box, later.box) > 0.5 &&
                sharedPairs(line.text, later.text) < OTHER_TEXT
            ) {
                toSec = later.atSec;
                break;
            }
        }

        for (const match of matches) {
            const box = matchBox({ line: { text: line.text, ...line.box }, match, aspect });
            const same = found.find(
                (item) => item.value === match.value && line.atSec <= item.toSec && covered(box, item.box) > 0.5
            );

            if (same) {
                // A value that was read a little beside its last place has to stay covered at both.
                same.box = union(same.box, box);
                same.toSec = Math.max(same.toSec, toSec);
            } else {
                found.push({ label: match.label, value: match.value, fromSec: line.atSec, toSec, box });
            }
        }
    }

    return found;
}

/** The places of the words that a person typed. A folded letter stands at the place of its own one. */
function typedIn(text: string, typed: readonly string[]): ReturnType<LineMatcher> {
    const plain = text
        .split("")
        .map((letter) => foldChat(letter)[0] ?? letter)
        .join("");
    return typed.flatMap((word) => {
        const matches: ReturnType<LineMatcher> = [];

        // Every place of it on the line: one that stays readable gives the whole value away.
        for (let start = plain.indexOf(word); start >= 0; start = plain.indexOf(word, start + 1)) {
            const end = start + word.length;
            matches.push({ kind: "text", label: "Your own text", value: text.slice(start, end), start, end });
        }

        return matches;
    });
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

/** The share of `a` that `b` covers. */
function covered(a: Box, b: Box): number {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return width > 0 && height > 0 ? (width * height) / (a.width * a.height) : 0;
}

const aspectOf = ({ context }: Scene) => context.source.width / context.source.height;

const privateText = defineFact<Hidden[]>({
    id: "private-text",
    phrase: "an address, a number, a key or a plate can be read on the screen",
    none: "nothing private was read on the screen",
    find(scene) {
        const hidden = hiddenIn(scene.facts, aspectOf(scene));
        return hidden.length > 0
            ? [
                  {
                      fromSec: hidden[0].fromSec,
                      toSec: Math.max(...hidden.map((item) => item.toSec)),
                      peakSec: hidden[0].fromSec,
                      score: 1,
                      sure: 1,
                      say: "it can be read on the screen",
                      data: hidden,
                  },
              ]
            : [];
    },
});

const wider = ({ x, y, width, height }: Box, room: number): Box => {
    const left = Math.max(0, x - room);
    const top = Math.max(0, y - room);
    return {
        x: left,
        y: top,
        width: Math.min(1, x + width + room) - left,
        height: Math.min(1, y + height + room) - top,
    };
};

/**
 * The guard that writes its blur into the edit by itself; undo takes it back. The screen is read once a second, so a
 * value that shows for less, or runs across the picture, can slip through.
 */
export class PrivateBlur extends ClipEffect<typeof PARAMS> {
    readonly id = "private-blur";
    readonly title = "Blur private data";
    readonly about =
        "Blurs email addresses, phone numbers, keys, card and bank numbers, licence plates and postal addresses that show on screen. It is applied by itself; undo takes it back.";
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly acceptsItself = true;
    readonly params = PARAMS;
    readonly when = privateText;

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { durationSec } = scene.facts;
        const typed = (own.words ?? "")
            .split(",")
            .map((word) => foldChat(word).trim())
            .filter(Boolean);
        const found = hiddenIn(scene.facts, aspectOf(scene), typed);
        const area = own.area
            ? [{ label: "Your own part", box: own.area, fromSec: 0, toSec: durationSec, ...own.when }]
            : [];

        if (found.length + area.length === 0) {
            return refuse(
                typed.length > 0
                    ? "these words were not read on the screen, so mark the part instead"
                    : "nothing private was read there, so mark the part that has to be hidden"
            );
        }

        const all = [...found.map((item) => ({ ...item, box: wider(item.box, own.room) })), ...area];
        const listed = found
            .slice(0, 3)
            .map(
                (item) =>
                    `${item.label.toLowerCase()} ${maskPrivate(item.value)} from ${item.fromSec.toFixed(0)} to ${item.toSec.toFixed(0)} s`
            )
            .join(", ");
        const more = found.length > 3 ? ` and ${found.length - 3} more` : "";
        const values = `${found.length} private value${found.length === 1 ? "" : "s"}: ${listed}${more}`;
        const what = [found.length > 0 ? values : "", area.length > 0 ? "the part that you marked" : ""];
        const style = own.style === "pixelate" || own.style === "black" ? own.style : "blur";
        return {
            ops: all.map(
                (item): EditOp => ({
                    op: "redact",
                    from: sec(item.fromSec),
                    to: sec(item.toSec),
                    rect: item.box,
                    style,
                    label: item.label,
                })
            ),
            does: "",
            reason: `${style === "blur" ? "Blurs" : "Hides"} ${what.filter(Boolean).join(" and ")}. The screen is read once a second, so look for what shows for less or moves.`,
            fromSec: Math.min(...all.map((item) => item.fromSec)),
            toSec: Math.max(...all.map((item) => item.toSec)),
        };
    }
}

export const privateBlur = new PrivateBlur();
