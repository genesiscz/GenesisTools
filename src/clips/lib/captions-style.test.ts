import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { libraryLook } from "@genesiscz/utils/recording-editor/looks";
import { layoutCard } from "@genesiscz/utils/recording-editor/text-layout";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { accentOf } from "./accent-word";
import { type CardWord, cardsAround, cardsOf, groupWords, rateOf, usualSize } from "./caption-cards";
import { helped, helpFor, LEAST_CONTRAST, letterContrast } from "./caption-contrast";
import { calmPath, pathAt } from "./caption-follow";
import { captionStyles, readStyle, STYLE_PARAMS, styledLook, writeStyle } from "./caption-style";
import {
    cutLongWords,
    hideTyped,
    splitLine,
    twoInPicture,
    withoutViewers,
    withSpeakers,
    withTyped,
} from "./caption-text";
import { propose } from "./director";
import type { Box, Fact } from "./facts";
import { partsOf } from "./layout";
import { cellsOf, litCells } from "./light";
import { READ_CHARS_PER_SEC } from "./modes";
import { forgetOwnStyle, readOwnStyles, saveOwnStyle } from "./own-styles";
import type { ParamValues } from "./params";
import { clipsDir } from "./paths";
import { overlap, takenBy, textRoom } from "./place-text";
import { setStage } from "./stage";
import { contextWith, factsWith, HEAD, heads, of, speech, WEBCAM } from "./test-facts";

const said = (text: string, wordSec = 0.3, from = 0): CardWord[] =>
    text.split(" ").map((word, index) => ({
        text: word,
        fromSec: from + index * wordSec,
        toSec: from + (index + 1) * wordSec,
        z: 0,
    }));
const texts = (groups: readonly CardWord[][]) => groups.map((group) => group.map((word) => word.text).join(" "));
const look = (id: string) => libraryLook(id) ?? textLookSchema.parse({});

describe("what stands together", () => {
    test("a letter alone goes with the word after it, also when the card is full", () => {
        expect(texts(groupWords(said("byli jsme tam dneska a potom domů"), { words: 5, letters: 24 }))).toEqual([
            "byli jsme tam dneska",
            "a potom domů",
        ]);
        expect(texts(groupWords(said("šel v pátek"), { words: 1, letters: 0 }))).toEqual(["šel", "v pátek"]);
    });

    test("a style with one word at a time gives one word", () => {
        expect(texts(groupWords(said("to je fakt dobrý"), { words: 1, letters: 0 }))).toEqual([
            "to",
            "je",
            "fakt",
            "dobrý",
        ]);
    });

    test("another speaker begins another card", () => {
        const words = said("ty jo co je").map((word, index) => ({ ...word, speaker: index < 2 ? 0 : 1 }));
        expect(texts(groupWords(words, { words: 4, letters: 20 }))).toEqual(["ty jo", "co je"]);
    });

    test("a word that would stand alone gets one from the full card before it", () => {
        const words = said("Co říkáš na mýho rebela, vole?", 0.3);
        expect(texts(groupWords(words, { words: 5, letters: 24 }))).toEqual(["Co říkáš na mýho", "rebela, vole?"]);
    });

    test("a name and its number stay together", () => {
        const words = said("nějakou záhadu z GTA 6, která bude trvat", 0.3);
        expect(texts(groupWords(words, { words: 4, letters: 24 }))).toEqual([
            "nějakou záhadu",
            "z GTA 6,",
            "která bude trvat",
        ]);
    });

    test("a sound that is no word gets no card of its own", () => {
        const words = [...said("tak jo.", 0.3), ...said("ehm", 0.4, 2), ...said("Z", 0.2, 3), ...said("jdeme", 0.4, 4)];
        const { cards, dropped } = cardsOf(words, { words: 4, letters: 20 }, 10);
        expect(texts(cards.map((card) => card.words))).toEqual(["tak jo.", "jdeme"]);
        expect(dropped).toBe(2);
    });

    test("a word that was cut out is seen in no part that plays, also not in the air before the cut", () => {
        // "tak" is said from 0 to 0.3 s, and the cut begins 0.1 s after it does.
        const words = said("tak jedeme domů", 0.3);
        const cut = { from: words[0].fromSec + 0.1, to: words[0].toSec };
        const { cards } = cardsAround(words, { words: 4, letters: 20 }, 10, [cut]);
        expect(texts(cards.map((card) => card.words))).toEqual(["tak", "jedeme domů"]);
        const [out, heard] = cards;
        expect([out.fromSec, out.toSec]).toEqual([cut.from, cut.to]);
        expect(out.words[0].fromSec).toBe(cut.from);
        expect(heard.fromSec).toBeGreaterThanOrEqual(cut.to);
        // Without a cut it is one card, as always.
        expect(cardsAround(words, { words: 4, letters: 20 }, 10, []).cards).toHaveLength(1);
    });

    test("a card that is too fast takes the free time, and then it loses its filler words", () => {
        const slow = cardsOf(said("neuvěřitelně rychle", 0.2), { words: 4, letters: 22 }, 10);
        expect(rateOf(slow.cards[0])).toBeLessThanOrEqual(READ_CHARS_PER_SEC);
        expect(slow.fast).toBe(0);
        // The next words begin at once, so there is no time to take.
        const fast = [...said("on prostě jakoby vyběhl", 0.15), ...said("strašně rychle zpoza rohu", 0.4, 0.6)];
        const { cards, dropped } = cardsOf(fast, { words: 4, letters: 30 }, 10);
        expect(texts(cards.map((card) => card.words))[0]).toBe("on vyběhl");
        expect(dropped).toBe(2);
    });
});

describe("the word that matters", () => {
    const words = (text: string, loud?: number) =>
        said(text).map((word, index) => ({ ...word, z: index === loud ? 3 : 0 }));

    test("a number, a strong word, a name and the loudest word stand out, small words never do", () => {
        expect(accentOf(words("dal za to 500 korun"))).toBe(3);
        expect(accentOf(words("to je nejlepší auto"))).toBe(2);
        expect(accentOf(words("včera přijel Karel domů"))).toBe(2);
        expect(accentOf(words("on tam vyběhl z rohu", 2))).toBe(2);
        expect(accentOf(words("a tak to je", 1))).toBeNull();
        // A caption track that sets no points writes the start of a sentence large in the middle of a line.
        expect(accentOf(words("teď já jsem Chceš"))).toBeNull();
        expect(accentOf(words("otevřel Jo"))).toBeNull();
    });

    test("the first word of a sentence is no name", () => {
        expect(accentOf(words("Potom přišel domů"))).toBeNull();
        expect(accentOf(words("Potom přišel"), "domů")).toBe(0);
    });
});

describe("a style that a person changes", () => {
    const style = captionStyles().find((item) => item.id === "jumping-box");

    test("each control writes what it reads", () => {
        const given: Record<string, string | number> = {
            color: "#112233",
            "said-color": "#445566",
            "accent-color": "#778899",
            font: "anton",
            capitals: "all",
            edge: 0.12,
            "edge-color": "#0A0B0C",
            shadow: 0.35,
            box: "word",
            "box-shape": "pill",
            "box-color": "#FF00AA",
            come: "drop",
            "come-by": "letter",
            show: "said",
            stay: "float",
            turn: -4,
            leave: "zoom",
        };
        expect(Object.keys(given).sort()).toEqual(STYLE_PARAMS.map((param) => param.id).sort());

        for (const [id, value] of Object.entries(given)) {
            const changed = readStyle(writeStyle(look("jumping-box"), { [id]: value }));
            expect({ id, value: Object.entries(changed).find(([key]) => key === id)?.[1] }).toEqual({ id, value });
        }
    });

    test("without a change it keeps its name, and each change has a name of its own", () => {
        if (!style) {
            throw new Error("the library has no jumping box");
        }

        expect(styledLook(style, { color: null }).id).toBe("jumping-box");
        const [red, blue] = ["#FF0000", "#0000FF"].map((color) => styledLook(style, { color }));
        expect(red.id).toMatch(/^jumping-box-x/);
        expect(red.id).not.toBe(blue.id);
        expect(red.look.fill.color).toBe("#FF0000");
    });
});

describe("the styles he saved before", () => {
    const styleIds = () => readOwnStyles().map((style) => style.id);
    const library = toolDataDir("styles", "library.json");

    test("are shown without a write, and handed over at the first change", () => {
        mkdirSync(clipsDir(), { recursive: true });
        const look = { title: "Stará", type: { font: "poppins" } };
        const before = { version: 1, styles: [{ id: "my-stara", title: "Stará", look }] };
        writeFileSync(clipsDir("caption-styles.json"), SafeJSON.stringify(before));

        expect(styleIds()).toEqual(["my-stara"]);
        expect(existsSync(library)).toBe(false);

        saveOwnStyle("Nová", textLookSchema.parse(look));
        expect(styleIds().sort()).toEqual(["my-nova", "my-stara"]);
        expect(forgetOwnStyle("my-stara")).toBe(true);
        expect(styleIds()).toEqual(["my-nova"]);
    });
});

describe("letters that can be read", () => {
    const day = { bright: 215, brightest: 250, darkest: 150, rough: 12 };
    const night = { bright: 20, brightest: 40, darkest: 0, rough: 8 };

    test("white letters on a bright picture get an edge, and a box where the picture is busy", () => {
        expect(helpFor(look("film"), night)).toBeNull();
        expect(helpFor(look("film"), day)).toBe("edge");
        expect(helpFor(look("film"), { ...day, rough: 60 })).toBe("box");
        // A look with an edge or a box of its own needs nothing.
        expect(helpFor(look("yellow-punch"), day)).toBeNull();
        expect(helpFor(look("breaking"), day)).toBeNull();
    });

    test("with the help the letters are clear", () => {
        for (const help of ["edge", "box"] as const) {
            expect(letterContrast(helped(look("film"), help), day) ?? 0).toBeGreaterThanOrEqual(LEAST_CONTRAST);
        }
    });

    test("the light of a picture is read cell by cell", () => {
        const frame = new Uint8Array(64 * 36).map((_, at) => (at % 64 < 32 ? 20 : 220));
        const cells = litCells({ kind: "light", atSec: 0, columns: 16, ...cellsOf(frame) });
        expect(cells).toHaveLength(16 * 9);
        expect([cells[0].bright, cells[15].bright, cells[0].rough]).toEqual([20, 220, 0]);
        expect(cells[17].box).toEqual({ x: 1 / 16, y: 1 / 9, width: 1 / 16, height: 1 / 9 });
    });

    test("captions over a bright game get their help, and over a dark one none", () => {
        const light = (level: string): Fact => ({
            kind: "light",
            atSec: 0,
            columns: 16,
            mean: level.repeat(144),
            rough: "04".repeat(144),
        });
        const looks = (level: string) => {
            const facts = factsWith([
                ...speech(1, "tak kluci dneska to konečně nějak dáme"),
                ...Array.from({ length: 30 }, (_, atSec) => ({ ...light(level), atSec })),
            ]);
            const chosen = (effect: string) => (effect === "acting-captions" ? [{ style: "film" }] : []);
            const [captions] = of(propose({ facts, context: contextWith(), chosen }), "acting-captions");
            return captions.ops.flatMap((op) => (op.op === "look" ? [op.look.outline.length] : []));
        };
        expect(looks("e8")).toEqual([1]);
        expect(looks("10")).toEqual([]);
    });
});

describe("where they stand", () => {
    const captionsOf = (facts: Fact[], values: ParamValues) => {
        const chosen = (effect: string) => (effect === "acting-captions" ? [values] : []);
        const list = propose({ facts: factsWith(facts), context: contextWith(), chosen });
        return of(list, "acting-captions")[0];
    };
    const words = speech(1, "tak kluci dneska to konečně nějak dáme a potom uvidíme co bude dál", 0.5);
    /** He sways a little, then he sits down on the other side. */
    const walking = (sec: number): Box => ({
        x: 0.36 + 0.004 * Math.sin(sec * 9) + (sec > 4 ? Math.min(0.1, (sec - 4) * 0.1) : 0),
        y: 0.2 + 0.004 * Math.cos(sec * 7),
        width: 0.12,
        height: 0.22,
    });

    test("a head that sways does not move the words, and one that leaves takes them along", () => {
        const at = (from: number, to: number) =>
            heads(from, to, walking).flatMap((fact) =>
                fact.kind === "head" ? [{ atSec: fact.atSec, x: fact.box.x, y: fact.box.y }] : []
            );
        expect(calmPath(at(0, 3.8))).toHaveLength(1);
        const path = calmPath(at(0, 12));
        expect(pathAt(path, 2).x).toBeCloseTo(0.36, 2);
        expect(pathAt(path, 11).x).toBeCloseTo(0.46, 1);
        // No jump: from one tenth of a second to the next it goes a small step.
        const steps = Array.from({ length: 119 }, (_, step) =>
            Math.abs(pathAt(path, step / 10 + 0.1).x - pathAt(path, step / 10).x)
        );
        expect(Math.max(...steps)).toBeLessThan(0.04);
    });

    test("words that follow the face go with it where the picture stands still, and never cover it", () => {
        // A head this wide gets a window with room beside it, and nothing moves but the head.
        const wide = (sec: number): Box => {
            const { x, y } = walking(sec);
            return { x: x - 0.04, y, width: 0.2, height: 0.36 };
        };
        const facts = [...heads(0, 30, wide), ...words];
        const captions = captionsOf(facts, { follow: "face", style: "clear", size: 0.6 });
        expect(captions.values?.follow).toBe("face");
        const [span] = setStage({ facts: factsWith(facts), context: contextWith() }).scene("acting-captions").context
            .layout;
        const camera = partsOf(span).find(({ part, role }) => part === "camera" && !role);
        const shown = camera?.source ?? { x: 0, y: 0, width: 1, height: 1 };
        const place = camera?.canvas ?? shown;
        const inPicture = (box: Box): Box => ({
            x: place.x + ((box.x - shown.x) / shown.width) * place.width,
            y: place.y + ((box.y - shown.y) / shown.height) * place.height,
            width: (box.width / shown.width) * place.width,
            height: (box.height / shown.height) * place.height,
        });
        const walked = inPicture(wide(9)).x - inPicture(wide(2)).x;
        expect(walked).toBeGreaterThan(0.1);
        const taken = takenBy(captions.ops);
        const middle = (sec: number) => {
            const text = taken.find(({ fromSec, toSec }) => sec >= fromSec && sec < toSec);
            return text ? text.box.x + text.box.width / 2 : 0;
        };
        expect(middle(7) - middle(2)).toBeCloseTo(walked, 1);
        expect(captions.ops.some((op) => op.op === "text" && (op.track?.length ?? 0) > 1)).toBe(true);
        const covered = heads(0, 30, wide).filter(
            (fact) =>
                fact.kind === "head" &&
                taken.some(
                    (text) =>
                        fact.atSec >= text.fromSec && fact.atSec < text.toSec && overlap(text.box, inPicture(fact.box))
                )
        );
        expect(covered).toEqual([]);
    });

    test("where the camera goes with the head, the head stands still in the picture, and so do the words", () => {
        const captions = captionsOf([...heads(0, 30, walking), ...words], { follow: "face", style: "clear" });
        const places = captions.ops.flatMap((op) => (op.op === "text" ? [{ x: op.x, moves: Boolean(op.track) }] : []));
        expect(places.length).toBeGreaterThan(1);
        expect(places.filter(({ x, moves }) => moves || x !== places[0].x)).toEqual([]);
    });

    test("a usual card has two lines at most, also in a style with large letters", () => {
        const talk = speech(1, "co říkáš na mýho rebela vole to je nejlepší auto který jsem kdy viděl", 0.4);

        for (const style of ["yellow-punch", "green-light", "boss-fight", "poster", "comic"]) {
            const captions = captionsOf(talk, { style });
            const lines = captions.ops.flatMap((op) =>
                op.op === "text"
                    ? [
                          layoutCard({
                              text: op.text,
                              look: look(style),
                              px: (op.size ?? 0) * 1080,
                              wrapPx: 0.62 * 1080,
                          }).lines.length,
                      ]
                    : []
            );
            expect({ style, most: Math.max(...lines) }).toEqual({ style, most: 2 });
        }
    });

    test("a text that is moved to the edge of the free part of the picture lies in it", () => {
        const room = textRoom({ facts: factsWith([]), context: contextWith() });

        for (const text of ["Jde vo to", "k vodě", "rebela, vole?", "Tak jo"]) {
            const shape = { text, size: 0.084, look: "yellow-punch", block: { width: 0.62 } } as const;
            const place = room.put(shape, { x: 0.9, y: 0.4 });
            expect(room.free(shape, place, { fromSec: 1, toSec: 2 })).toBe(true);
        }
    });

    test("with two people the words stay with one of them", () => {
        const pair = [0.1, 0.62].flatMap((x, side) =>
            // Now one of them is the larger one and now the other.
            heads(0, 10, (sec) => {
                const size = Math.floor(sec) % 2 === side ? 0.2 : 0.18;
                return { x, y: 0.15, width: size / 2, height: size };
            })
        );
        // Short lines, because a long one does not fit under somebody who stands at the side of the picture.
        const captions = captionsOf([...pair, ...words], { follow: "face", style: "clear", size: 0.5, words: 2 });
        const places = captions.ops.flatMap((op) => (op.op === "text" ? [op.x ?? 0.5] : []));
        expect(places.length).toBeGreaterThan(2);
        expect(Math.max(...places) - Math.min(...places)).toBeLessThan(0.1);
    });

    test("on the seam they stand on the line of the two pictures", () => {
        const window: Fact = { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 };
        const captions = captionsOf([window, ...heads(0, 30, () => HEAD), ...words], {
            follow: "seam",
            style: "clear",
        });
        expect(captions.values?.follow).toBe("seam");
        const [first] = takenBy(captions.ops);
        expect(first.box.y).toBeLessThan(0.45);
        expect(first.box.y + first.box.height).toBeGreaterThan(0.38);
    });

    test("a place that a clip does not have falls back to one that it has", () => {
        expect(captionsOf(words, { follow: "seam" }).values?.follow).toBe("still");
        expect(captionsOf(words, { follow: "behind" }).values?.follow).toBe("still");
    });
});

describe("who says it", () => {
    const two = (sec: number): Fact[] =>
        [0.2, 0.7].map((x, side) => ({
            kind: "head",
            atSec: sec,
            box: { x, y: 0.2, width: 0.12, height: 0.3 },
            // The left one talks for three seconds, then the right one.
            mouthOpen: sec < 3 === (side === 0) ? 0.3 + 0.3 * Math.sin(sec * 25) : 0.05,
        }));
    const facts = factsWith(Array.from({ length: 60 }, (_, step) => two(step / 10)).flat());
    const words = [...said("tak co ty na to", 0.4), ...said("já nevím vůbec", 0.4, 3.2)].map((word) => ({
        ...word,
        estimated: false,
    }));

    test("the mouth that moves has the words, for a whole phrase", () => {
        const speakers = withSpeakers(words, twoInPicture(facts, contextWith())).map((word) => word.speaker);
        expect(speakers).toEqual([0, 0, 0, 0, 0, 1, 1, 1]);
        expect(withSpeakers(words, []).every((word) => word.speaker === undefined)).toBe(true);
    });

    test("two small heads count in the camera window and nowhere else", () => {
        const pair = [WEBCAM.x + 0.03, WEBCAM.x + 0.15].flatMap((x) =>
            heads(0, 5, () => ({ x, y: 0.1, width: 0.04, height: 0.07 }))
        );
        const window: Fact = { kind: "webcam-box", fromSec: 0, toSec: 5, box: WEBCAM, score: 1 };
        expect(twoInPicture(factsWith([window, ...pair]), contextWith())).toHaveLength(25);
        expect(twoInPicture(factsWith(pair), contextWith())).toEqual([]);
    });

    test("a typed line knows when the words were said that it stands for", () => {
        const [typed] = withTyped(words.slice(0, 5), [{ fromSec: 0, toSec: 2, text: "tak co ty na to?" }], () => 0);
        expect(typed.heard).toHaveLength(5);
        expect(typed.heard?.[1].fromSec).toBeCloseTo(0.4);
    });

    test("a long line of a person becomes cards that a person can read, and none of its words is lost", () => {
        const text = "tohle je opravdu dlouhá věta kterou nikdo nestihne přečíst když stojí celá najednou";
        const cards = splitLine({ fromSec: 2, toSec: 10, text });
        expect(cards.map((card) => card.text).join(" ")).toBe(text);
        expect(Math.max(...cards.map((card) => card.text.length))).toBeLessThanOrEqual(40);
        expect(Math.min(...cards.map((card) => card.text.length))).toBeGreaterThan(15);
        expect([cards[0].fromSec, cards.at(-1)?.toSec]).toEqual([2, 10]);
        expect(splitLine({ fromSec: 2, toSec: 4, text: "to je krátký" })).toHaveLength(1);
    });

    test("a word without an end is cut, and the longest Czech word is not", () => {
        expect(cutLongWords("nejneobhospodařovávatelnějšími")).toBe("nejneobhospodařovávatelnějšími");
        expect(
            cutLongWords(`to ${"ha".repeat(50)}`)
                .split(" ")
                .map((word) => word.length)
        ).toEqual([2, 25, 25, 25, 25]);
    });
});

describe("what a card may not do", () => {
    test("a hanging letter stays with the voice that said it", () => {
        const words = [...said("tak v", 0.3).map((word) => ({ ...word, speaker: 0 })), ...said("Praze", 0.3, 0.6)];
        expect(texts(groupWords([words[0], words[1], { ...words[2], speaker: 1 }]))).toEqual(["tak v", "Praze"]);
    });

    test("a lonely word joins its neighbour only while the card holds their letters", () => {
        const words = said("extraordinary circumstances", 0.6);
        expect(texts(groupWords(words))).toEqual(["extraordinary", "circumstances"]);
    });

    test("help takes the colour of the letters as they are shown", () => {
        const white = textLookSchema.parse({ fill: { color: "#FFFFFF" } });
        expect(helped(white, "edge").outline[0].color).toBe("#101014");
        expect(helped(white, "edge", "#101014").outline[0].color).toBe("#FFFFFF");
    });

    test("in a typed line the word goes at the place where it was bleeped", () => {
        const spoken = said("kurva to je kurva", 0.5).map((word) => ({ ...word, estimated: false }));
        const [typed] = withTyped(spoken, [{ fromSec: 0, toSec: 2, text: "kurva to je kurva" }], () => 0);
        const context = { ...contextWith(), muted: [{ fromSec: 1.5, toSec: 2 }] };
        expect(hideTyped([typed], spoken, context)[0].text).toBe("kurva to je k••••");
        // He left one of them out, so nobody knows which one stayed: it goes.
        const [shorter] = withTyped(spoken, [{ fromSec: 0, toSec: 2, text: "to je kurva ale" }], () => 0);
        expect(hideTyped([shorter], spoken, context)[0].text).toBe("to je k•••• ale");
    });

    test("a camera cut during a glide moves the words at the cut", () => {
        const at = (atSec: number, x: number) => ({ atSec, x, y: 0.5 });
        const points = [
            ...[0, 0.1, 0.2, 0.3].map((sec) => at(sec, 0.2)),
            ...[0.35, 0.45, 0.55, 0.66, 0.7].map((sec) => at(sec, 0.3)),
            ...[0.8, 0.82, 0.84].map((sec) => at(sec, 0.8)),
            ...[0.9, 1, 1.1].map((sec) => at(sec, 0.3)),
        ];
        const keys = calmPath(points);
        const times = keys.map(({ atSec }) => atSec);
        expect(times).toEqual([...times].sort((a, b) => a - b));
        expect(pathAt(keys, 0.82).x).toBeCloseTo(0.8);
    });

    test("a spoken name goes also without the digits and the signs of the login", () => {
        const words = [{ text: "Coffee" }, { text: "Guy," }];
        const viewers = new Set(["coffee_guy_99"]);
        expect(withoutViewers(words, { viewers }).map(({ text }) => text)).toEqual(["•••", "•••,"]);
    });
});

describe("a part that is switched off", () => {
    const look = textLookSchema.parse({ fill: { color: "#FFFFFF" } });

    test("stays off when its saved shape or colour is applied too", () => {
        const off = writeStyle(look, { box: "none", "box-color": "#123456", edge: 0, "edge-color": "#123456" });
        expect(off.box).toBeUndefined();
        expect(off.outline).toEqual([]);
    });
});

test("capitals that he set to Nothing stay Nothing when the look is read again", () => {
    const look = writeStyle(textLookSchema.parse(libraryLook("jumping-box")), { capitals: "none" });
    expect(readStyle(look).capitals).toBe("none");
    expect(readStyle(writeStyle(look, { capitals: "loud" })).capitals).toBe("loud");
});

describe("the end of a short card and a box that shows through", () => {
    const said = (text: string, fromSec: number, speaker: number) => ({
        ...{ text, fromSec, toSec: fromSec + 0.02, z: 0, speaker },
    });

    test("the shortest card stands into neither the next one nor past the clip", () => {
        const { cards } = cardsOf([said("one", 1, 0), said("two", 1.05, 1), said("three", 9.96, 0)], usualSize(4), 10);
        expect(cards.map(({ toSec }) => toSec)).toEqual([1.05, expect.any(Number), 10]);
    });

    test("a bright picture through a box counts against the letters", () => {
        const half = (opacity: number) =>
            textLookSchema.parse({
                ...look("film"),
                outline: [],
                fill: { color: "#FFFFFF" },
                box: { around: "line", shape: "round", color: "#101014", opacity, padX: 0.3, padY: 0.16 },
            });
        const white = { bright: 255, brightest: 255, darkest: 255, rough: 0 };
        expect(letterContrast(half(1), white)).toBeGreaterThan(15);
        expect(letterContrast(half(0.5), white) ?? 0).toBeLessThan(LEAST_CONTRAST);
        expect(letterContrast(half(0.66), white) ?? 0).toBeGreaterThanOrEqual(LEAST_CONTRAST);
    });
});
