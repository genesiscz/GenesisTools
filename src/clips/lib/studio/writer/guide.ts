import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { DRAWINGS, drawingNamed } from "../drawings";
import { numbersIn } from "../evidence";
import { PLAIN_SCENES, sceneGuide } from "../scenes/guide";

/**
 * What a writer has to know about a drawing that its schema cannot say: what a viewer sees and when it fits. A new
 * drawing gets a line here; a test holds the two tables together.
 */
export const GUIDE: Readonly<Record<string, string>> = {
    scene: "A place with actors and a camera. The picture that a writer takes first: scenes/guide.ts has its whole text.",
    counter:
        "A big number that counts up to `to` with its `unit`. mood 'asks' shows a puzzled figure and suits the question of the video, 'heavy' a thing pulled down by weight, 'light' a thing floating. `wide` adds an arrow with a width, like '1 km'. Leave picture, backdrop and faceAt null.",
    blocks: "`count` blocks (or elephants) fall one after another onto one place: a quantity one can picture, such as how many of something. Leave picture and faceAt null. `label` is the thing counted.",
    drops: "One big lump breaks into very many small drops. Fits 'it is not one piece, it is many small ones' and evaporation, rain or spray. At most ONCE in a video, and only when the sentence is about drops or many small pieces.",
    cube: "A cube with an edge length `edge` fills with dots and a number: 'in one cubic metre there are N of them'. `to` is the number, `unit` the word after it, `label` the thing.",
    ruler: "A small drop falls `way` units next to a ruler in exactly one second: how far something gets in a second.",
    arrows: "Two arrows push on one thing, the bigger one wins: a balance, a force, one thing that is stronger than another, or a thing that goes up and another that stays. up.text and down.text are one or two words.",
    journey: "A clock and the sky run `hours` hours while something falls or travels: how long a way takes.",
    inside: "A thing cut open shows 2 to 4 labelled layers, from the outside to the middle: what something is made of, or what surrounds what. thing is its name, each label one or two words.",
    path: "Something goes from one place over others to the last one, 2 to 4 stops with a small picture and a word each: how a thing gets from A to C.",
    "before-after":
        "A slider goes over one state and leaves the other: what changes, or two things that are opposite. Each state has a picture, a word and a size.",
    who: "2 to 4 things side by side, each lights up when the voice names it: a list, a comparison, the parts of an answer. namedAt is the index of the word in say at which the shot names it, divided by the number of words of the shot.",
    "source-line":
        "The last picture of a video: large last words (title), and the word for 'Sources' (label). The names of the publishers come from the sources by themselves. Only as the very last shot.",
};

/** The values of a drawing that a viewer reads as a number. A drawing without a line shows none. */
const SHOWN: Readonly<Record<string, readonly string[]>> = {
    counter: ["to"],
    blocks: ["count"],
    cube: ["to"],
    ruler: ["way"],
    journey: ["hours"],
};

export const SCENE = "scene";
/** The plain drawings that a writer may take: the ones that are about one number, and the last words with the sources. */
export const SLIDES: readonly string[] = [...Object.keys(SHOWN), "source-line"];

/** What may take the place of a picture that cannot stay: places without a word or a number. */
export const PLAIN_PICTURES = PLAIN_SCENES;

/** It says "many small pieces" and no more, so a second one in a video shows nothing new. */
export const ONCE = "drops";

export function numbersShown(drawing: string, values: Readonly<Record<string, unknown>>, language: string): number[] {
    if (drawing === SCENE) {
        return drawingNamed(SCENE)
            .says(values, language)
            .flatMap((text) => numbersIn(text, language));
    }

    return (SHOWN[drawing] ?? []).flatMap((key) => {
        const value = values[key];
        return typeof value === "number" ? [value] : [];
    });
}

/** The drawings as a writer reads them: what each shows and the JSON schema of its values. */
export function drawingsForWriter(): string {
    const slides = DRAWINGS.filter(({ id }) => SLIDES.includes(id)).map(({ id, title, values }) => {
        const schema = z.toJSONSchema(values, { io: "input" });
        const rule = SHOWN[id]
            ? `\nIt shows a number (${SHOWN[id].join(", ")}): use it only in a sentence that says this number.`
            : "";
        return `## ${id}: ${title}\n${GUIDE[id] ?? ""}${rule}\nvalues: ${SafeJSON.stringify(schema.properties)}`;
    });
    return [
        `# scene\n${sceneGuide()}`,
        '# Plain drawings, only for a sentence that is about one number, and source-line for the end. Each can also stand inside a scene as "board": { "drawing": name, "values": {...} } (not journey).',
        ...slides,
    ].join("\n\n");
}
