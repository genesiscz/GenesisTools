import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type FactOf, factsOf } from "../facts";
import { clamp } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";
import { headOnCanvas } from "./words-of";

const DROPS = { min: 6, max: 12 };
const STEPS = 5;
const STEP_SEC = 0.1;
const STAGGER_SEC = 0.13;

const PARAMS = defineParams([
    {
        id: "drops",
        label: "How many fall",
        kind: "number",
        min: 3,
        max: 24,
        step: 1,
        unit: "count",
        default: null,
        main: true,
    },
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.05,
        max: 0.22,
        step: 0.005,
        unit: "percent",
        default: 0.09,
        main: true,
        part: "size",
    },
    {
        id: "stay",
        label: "How long it lasts",
        kind: "number",
        min: 1.5,
        max: 8,
        step: 0.1,
        unit: "seconds",
        default: 2.8,
        main: true,
    },
    { id: "emote", label: "Which emote", kind: "choice", options: [], default: null },
    {
        id: "land",
        label: "Where they land",
        kind: "choice",
        options: [
            { id: "head", title: "On his head and shoulders" },
            { id: "floor", title: "At the bottom of the picture" },
        ],
        default: "head",
    },
]);

/** Where drop k comes to rest: across the top of the head, and every third one on a shoulder beside it. */
export function landing(head: { x: number; y: number; width: number; height: number }, k: number) {
    const centre = head.x + head.width / 2;

    if (k % 3 === 2) {
        const side = k % 2 === 0 ? 1 : -1;
        return {
            x: clamp(centre + side * head.width * (0.95 + (k % 4) * 0.12), 0.06, 0.94),
            y: clamp(head.y + head.height * (1.3 + (k % 2) * 0.12), 0, 0.96),
        };
    }

    const across = ((k * 5) % 7) / 6;
    return {
        x: clamp(head.x + head.width * (across * 1.1 - 0.05), 0.06, 0.94),
        // The head box starts at the brows; hair or a cap stands above it.
        y: clamp(head.y - head.height * 0.32 + (k % 3) * 0.012, 0.03, 0.96),
    };
}

type Art = FactOf<"emote-art">;

const commonFactor = (a: number, b: number): number => (b === 0 ? a : commonFactor(b, a % b));

/** Next to each other along the bottom, in an order that looks thrown. */
function onFloor(k: number, drops: number) {
    // A step that shares a factor with the count would land many drops in one place.
    let step = 7;

    while (commonFactor(step, drops) !== 1) {
        step++;
    }

    return { x: clamp((((k * step) % drops) + 0.5) / drops, 0.06, 0.94), y: 0.86 - (k % 3) * 0.02 };
}

const walls = defineFact<Art[]>({
    id: "emote-wall",
    phrase: "{people} people or more write the same emote within 5 s",
    none: ({ facts }) =>
        factsOf(facts, "emote-art").length > 0
            ? "too few people write the same emote at once"
            : "no emote was written by many people at once",
    numbers: [
        {
            param: {
                id: "people",
                label: "How many people must write it",
                kind: "number",
                min: 3,
                max: 60,
                step: 1,
                unit: "count",
                default: null,
            },
            value: { careful: 15, normal: 8, wild: 4 },
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        const all = factsOf(facts, "emote-art").sort((a, b) => b.people - a.people);
        return all
            .filter((art) => art.people >= read("people"))
            .map((art) => ({
                fromSec: art.atSec,
                toSec: art.atSec,
                peakSec: art.atSec,
                score: Math.min(1, 0.4 + art.people / 33),
                sure: 0.95,
                say: `${art.people} people wrote it within 5 s`,
                data: [art, ...all.filter((other) => other !== art)],
            }));
    },
});

export class EmoteRain extends ClipEffect<typeof PARAMS> {
    readonly id = "emote-rain";
    readonly title = "Emote rain";
    readonly about = "The emote that the chat used most falls and lands on the head and the shoulders.";
    readonly group = "chat";
    readonly size = "large";
    readonly worth = 0.75;
    readonly needs = ["face"] as const;
    readonly limits = { perClip: { careful: 0, normal: 1, wild: 1 }, apartSec: 0, notWith: ["chat-storm"] };
    readonly params = PARAMS;
    readonly when = walls;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const arts = walls.of(moment) ?? factsOf(facts, "emote-art");
        const art = arts.find((item) => item.name === own.emote) ?? arts[0];

        if (!art) {
            return refuse("the clip has no picture of an emote");
        }

        const from = Math.max(0, Math.min(moment.peakSec, facts.durationSec - own.stay));
        const head = own.land === "head" ? headOnCanvas(facts, context, from + 1) : null;

        if (own.land === "head" && !head) {
            return refuse("no head is there that it could land on");
        }

        const drops = own.drops ?? clamp(art.uses, DROPS.min, DROPS.max);
        // Many drops in a short rain follow each other faster, so that the last one still lands.
        const stagger = Math.min(STAGGER_SEC, Math.max(0.02, (own.stay - STEPS * STEP_SEC - 0.5) / drops));
        const ops = Array.from({ length: drops }, (_, k) => k).flatMap((k): EditOp[] => {
            const rest = head ? landing(head, k) : onFloor(k, drops);
            const start = from + k * stagger;
            return Array.from({ length: STEPS + 1 }, (_, step): EditOp => {
                // It gathers speed as it falls, and the last step stays until the rain ends.
                const share = (step / STEPS) ** 2;
                const at = start + step * STEP_SEC;
                const until = step === STEPS ? from + own.stay : at + STEP_SEC;
                return {
                    op: "layerAdd",
                    kind: "image",
                    file: art.file,
                    name: "Emote rain",
                    startUs: Math.round(at * 1e6),
                    endUs: Math.round(until * 1e6),
                    x: sec(rest.x),
                    y: sec(0.02 + (rest.y - 0.02) * share),
                    width: own.size,
                };
            });
        });
        return {
            ops,
            does: `${art.name} rains at ${clockAt(from)}`,
            fromSec: from,
            toSec: Math.min(facts.durationSec, from + own.stay),
            values: { drops, emote: art.name },
            options: { emote: arts.map(({ name }) => ({ id: name, title: name })) },
        };
    }
}

export const emoteRain = new EmoteRain();
