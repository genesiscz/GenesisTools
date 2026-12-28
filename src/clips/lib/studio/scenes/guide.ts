import { SafeJSON } from "@genesiscz/utils/json";
import { ACTORS } from "./actors";
import { ACTS } from "./acts";
import { type SceneValues, sceneValues } from "./data";
import { PLACES } from "./places";
import { RULES } from "./rules";

/** What a writer has to know to compose a scene. It is made from the tables, so a new place or act is in it by itself. */

type Written = Record<string, unknown>;

/** Scenes that show how it is meant. A test holds them against the rules. */
export const EXAMPLES: ReadonlyArray<{ say: string; values: Written }> = [
    {
        say: "The sun turns the water into vapor, but the salt has to stay.",
        values: {
            place: "sea",
            actors: [
                { id: "sun", is: "sun", at: "sky-right", acts: [{ do: "shine", to: "drops", at: 0.2 }] },
                {
                    id: "drops",
                    is: "drop",
                    at: "water",
                    count: 3,
                    size: 0.6,
                    acts: [{ do: "evaporate", to: "sky-left", at: { word: 3 } }],
                },
                { id: "salt", is: "salt", at: "under-left", acts: [{ do: "reach", to: "drops", at: { word: 7 } }] },
            ],
            labels: [{ text: "salt stays", on: "salt", at: { word: 8 } }],
        },
    },
    {
        say: "The river carries it to the sea.",
        values: {
            place: "mountains",
            camera: { move: "pan", from: "river-top", to: "drop" },
            actors: [
                {
                    id: "drop",
                    is: "drop",
                    at: "river-top",
                    acts: [
                        { do: "carry", to: "salt", at: 0 },
                        { do: "go", to: "river-mouth", at: 0.4, for: 2 },
                    ],
                },
                { id: "salt", is: "salt", at: "river-top", size: 0.7 },
            ],
        },
    },
    {
        say: "Look closer: it is made of very many tiny drops.",
        values: {
            place: "sky",
            into: "in-cloud",
            camera: { move: "enter", to: "cloud", at: { word: 1 } },
            actors: [
                { id: "cloud", is: "cloud", at: "middle", size: 1.2 },
                { id: "tiny", is: "drop", at: "in-middle", count: 7, size: 0.5 },
            ],
            labels: [{ text: "tiny drops", on: "tiny", at: { word: 5 } }],
        },
    },
];

const CAMERAS: Readonly<Record<SceneValues["camera"]["move"], string>> = {
    hold: "stands. Only when the actors do enough by themselves",
    push: "comes slowly nearer to its `to`",
    pull: "starts near its `to` and goes back, so that one sees how large everything around it is",
    pan: "goes from its `from` to its `to`; an actor in `to` is followed on his way",
    dive: "goes down: from the sky below the water, or deep into the ground",
    rise: "goes up",
    enter: "flies into its `to` and is then inside the place named in `into` (in-drop, in-cloud, in-cell, in-air)",
};

const SHAPE = `{ "place": name, "time": "day" | "sunset" | "night", "weather": "calm" | "rain" | "snow",
  "camera": { "move": name, "to": spot or actor id, "from": spot or actor id, "zoom": 0.4 to 2.2 },
  "into": place (only with the camera enter),
  "actors": [{ "id": your name for him, "is": actor, "at": spot, "size": 0.15 to 3 (1 is usual), "count": 1 to 40,
     "mood": "calm" | "happy" | "strain" | "bored" | "scared" | "sad", "color": name, "amount": number,
     "acts": [{ "do": act, "at": when, "to": spot or actor id, "for": seconds, "by": number }] }],
  "labels": [{ "text": 1 to 4 words, "on": actor id or spot, "at": when, "until": when, "big": true for a number }] }
when = seconds since the shot began (0.4), or { "word": 5 }: the moment of that word of the sentence, counted from 0 as fromWord is.
Leave out what you do not need. Only place is a must.`;

const lines = (rows: ReadonlyArray<readonly [string, string]>) =>
    rows.map(([name, text]) => `- ${name}: ${text}`).join("\n");

export function sceneGuide(): string {
    const places = Object.values(PLACES).map(
        ({ id, about, spots }) =>
            [
                id,
                `${about} Spots: ${Object.entries(spots)
                    .map(([name, { says }]) => `${name} (${says})`)
                    .join("; ")}`,
            ] as const
    );
    const actors = Object.values(ACTORS).map(
        ({ id, about, colors }) => [id, colors.length > 0 ? `${about}. color: ${colors.join(", ")}` : about] as const
    );
    const acts = Object.entries(ACTS).map(
        ([name, { says, needs, seconds }]) => [name, `${says}.${needs ? " Needs to." : ""} Takes ${seconds} s`] as const
    );
    return [
        "A place that fills the picture, actors who do what the sentence says, and one movement of the camera.",
        SHAPE,
        "PLACES",
        lines(places),
        "ACTORS (all of them have a body and a face or a clear shape; they blink, breathe and look at each other by themselves)",
        lines(actors),
        "ACTS",
        lines(acts),
        "CAMERA (one movement in a shot)",
        lines(Object.entries(CAMERAS)),
        "HOW A GOOD SCENE IS MADE",
        "- Show the verb of the sentence: something goes, falls, breaks, is carried or has to stay. Put the act on the word that says it.",
        "- One to three actors, large ones. The one that matters stands in the upper half. Nobody stands where the captions are, and no spot is there.",
        "- Compare with something known: a person, a house, an elephant, a tower. For an amount that one can count use count.",
        "- Take another place or another time of day than the shot before. A video shows at least 4 places.",
        "- Go inside (enter) at least once when the answer is in something small.",
        `- At most ${RULES.labelsAtOnce} labels at once, each at least ${RULES.labelSec} s. Most scenes need one or none, because the captions say the sentence already.`,
        `- Something begins, moves or appears at least every ${RULES.stillSec} s.`,
        "- A number in a label or in amount has to be in the sentence.",
        "EXAMPLES",
        ...EXAMPLES.map(({ say, values }) => `"${say}"\n${SafeJSON.stringify(values)}`),
    ].join("\n");
}

/** Scenes without a word, for a sentence whose own picture cannot stay. */
export const PLAIN_SCENES: ReadonlyArray<{ place: SceneValues["place"]; values: Written }> = [
    {
        place: "sky",
        values: {
            place: "sky",
            camera: { move: "push", to: "middle" },
            actors: [{ id: "viewer", is: "person", at: "hill-left", acts: [{ do: "wave", at: 0.4 }] }],
        },
    },
    {
        place: "sea",
        values: {
            place: "sea",
            camera: { move: "push", to: "under" },
            actors: [
                {
                    id: "fish",
                    is: "fish",
                    at: "under-right",
                    count: 2,
                    size: 0.8,
                    acts: [{ do: "go", to: "under-left", at: 0.3, for: 2 }],
                },
            ],
        },
    },
    {
        place: "street",
        values: {
            place: "street",
            camera: { move: "pull", to: "street" },
            actors: [{ id: "viewer", is: "person", at: "street", acts: [{ do: "wave", at: 0.4 }] }],
        },
    },
];

export const readScene = (values: unknown): SceneValues | null => sceneValues.safeParse(values).data ?? null;
