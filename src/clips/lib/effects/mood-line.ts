import { liveLines } from "../chat-lines";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import { TEXT_LOOK, WHEN, writeSeries } from "./text-parts";

const BARS = "▁▂▃▄▅▆▇█";
const MIN_PEAK = 4;

const PARAMS = defineParams([
    {
        id: "length",
        label: "How many seconds the line shows",
        kind: "number",
        min: 6,
        max: 24,
        step: 1,
        unit: "count",
        default: 16,
        main: true,
    },
    { id: "number", label: "Show the number of people", kind: "switch", default: true },
    ...TEXT_LOOK,
    { ...WHEN, maxSec: 180 },
]);

/** For each second of the clip the number of different people who wrote in it. */
export function peoplePerSecond(lines: ReadonlyArray<{ atSec: number; by: number }>, durationSec: number): number[] {
    const seconds = Array.from({ length: Math.ceil(durationSec) }, () => new Set<number>());

    for (const line of lines) {
        seconds[Math.floor(line.atSec)]?.add(line.by);
    }

    return seconds.map((people) => people.size);
}

const talking = defineFact<number[]>({
    id: "busy-chat",
    phrase: `{messages} messages or more come in the clip, and at least ${MIN_PEAK} people write in one second`,
    none: ({ facts }) => `only ${liveLines(facts).length} messages come in the clip, so the line would be flat`,
    numbers: [
        {
            param: {
                id: "messages",
                label: "How many messages the clip must have",
                kind: "number",
                min: 5,
                max: 200,
                step: 5,
                unit: "count",
                default: null,
            },
            value: 20,
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        const lines = liveLines(facts);
        const people = peoplePerSecond(lines, facts.durationSec);
        const peak = Math.max(0, ...people);
        return lines.length >= read("messages") && peak >= MIN_PEAK
            ? [
                  {
                      fromSec: 0,
                      toSec: facts.durationSec,
                      peakSec: 0,
                      score: Math.min(1, peak / 25),
                      sure: 0.9,
                      say: `${lines.length} messages come in the clip, at most ${peak} people in one second`,
                      data: people,
                  },
              ]
            : [];
    },
});

export class MoodLine extends ClipEffect<typeof PARAMS> {
    readonly id = "mood-line";
    readonly title = "Chat mood line";
    readonly about = "A thin line at the bottom edge jumps like a heart monitor with the number of people who write.";
    readonly group = "chat";
    readonly worth = 0.5;
    readonly needs = ["chat"] as const;
    // Something that moves at the edge for the whole clip takes the eye from the person, so it waits for the wild mode.
    readonly limits = { perClip: { careful: 0, normal: 0, wild: 1 }, apartSec: 0, notWith: ["vote-bar"] };
    readonly params = PARAMS;
    readonly when = talking;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts } = scene;
        const people = talking.of(moment) ?? peoplePerSecond(liveLines(facts), facts.durationSec);
        const peak = Math.max(0, ...people);

        if (peak === 0) {
            return refuse("nobody writes in this clip");
        }

        const during = own.when ?? { fromSec: 0, toSec: facts.durationSec };
        const textAt = (second: number): string => {
            const window = people.slice(Math.max(0, second + 1 - own.length), second + 1);
            const padded = [...Array.from({ length: own.length - window.length }, () => 0), ...window];
            const line = padded.map((count) => BARS[Math.round((count / peak) * (BARS.length - 1))]).join("");
            return own.number ? `${line} ${String(people[second]).padStart(2, "0")}` : line;
        };
        const texts = people.flatMap((_, second) => {
            const fromSec = Math.max(during.fromSec, second);
            const toSec = Math.min(during.toSec, facts.durationSec, second + 1);
            return toSec - fromSec > 0.05 ? [{ text: textAt(second), during: { fromSec, toSec } }] : [];
        });
        const series = writeSeries({
            scene,
            own,
            texts,
            probe: { text: textAt(0), during },
            sizes: [0.032],
            wanted: { x: 0.5, y: 0.87 },
            wrap: 0.9,
            animate: { kind: "fade", ms: 100 },
        });
        return "refused" in series
            ? series
            : {
                  ops: series.ops,
                  does: "A line of the chat at the edge",
                  ...during,
                  values: { ...series.values, when: during },
              };
    }
}

export const moodLine = new MoodLine();
