import type { ChatLine } from "../chat-messages";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { shapeOf } from "../clip-shape";
import { clockAt } from "../clock-text";
import { CHAT_DELAY_SEC, defineFact, type Moment, near, type Scene, signal } from "../conditions";
import type { FactOf } from "../facts";
import { factsOf } from "../facts";
import { strong } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { type Place, type Taken, type TextOp, textBox, textRoom } from "../place-text";
import { LOW_ZONE, SAFE_ZONE } from "../safe-zone";
import { foldChat } from "../words";
import { captionsTaken } from "./acting-captions";
import { withoutNames } from "./chat-punchline";
import { sec } from "./make";
import { reactionZooms } from "./punch-in";

const MIN_SHOWN = 6;
const GUST_SEC = 7;

const PARAMS = defineParams([
    {
        id: "most",
        label: "How many at a time",
        kind: "number",
        min: 2,
        max: 14,
        step: 1,
        unit: "count",
        // More than this at once is a wall of text over the picture, seen on a busy real chat.
        default: 7,
        main: true,
    },
    {
        id: "stay",
        label: "How long each one stays",
        kind: "number",
        min: 1,
        max: 6,
        step: 0.1,
        unit: "seconds",
        default: 2.6,
        main: true,
    },
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.7,
        max: 1.8,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
        part: "size",
    },
    {
        id: "side",
        label: "Where they fly in",
        kind: "choice",
        options: [
            { id: "around", title: "Around him" },
            { id: "left", title: "On the left" },
            { id: "right", title: "On the right" },
            { id: "low", title: "In the lower half" },
        ],
        default: "around",
    },
    { id: "when", label: "When", kind: "span", minSec: 1, maxSec: 30, default: null },
]);
type Own = ValuesOf<typeof PARAMS>;
/** Whether a place belongs to the part of the picture that was chosen. */
const ON_SIDE: Record<string, (place: Place) => boolean> = {
    around: () => true,
    left: ({ x }) => x < 0.5,
    right: ({ x }) => x >= 0.5,
    low: ({ y }) => y >= 0.5,
};
const MIN_LIVE_SEC = 0.8;
const MAX_CHARS = 36;
const BLOCK = 0.4;
/** Below this a message cannot be read on a phone, and the editor refuses a text under 0.02. */
const MIN_SIZE = 0.03;
/** The number on a repeated message changes no more often than this, and at most so many times. */
const COUNT_STEP = { leastSec: 0.6, most: 6 };
/** The buttons of TikTok, Reels and Shorts stand on the right, below the middle. */
const BUTTONS: Taken = {
    fromSec: 0,
    toSec: Number.POSITIVE_INFINITY,
    box: { x: 0.87, y: 0.45, width: 0.13, height: 0.45 },
};

const ROWS = Array.from({ length: 13 }, (_, index) => sec(0.09 + index * 0.063));
const PLACES: Place[] = ROWS.flatMap((y) => [0.23, 0.72, 0.48].map((x) => ({ x, y })));

/** All places in an order that looks thrown, and is the same at every run: the step has no common factor with 39. */
function placesFor(turn: number): Place[] {
    const aside = { x: (((turn * 7) % 9) - 4) * 0.012, y: (((turn * 5) % 7) - 3) * 0.005 };
    return PLACES.map((_, index) => {
        const { x, y } = PLACES[(turn * 17 + index * 7) % PLACES.length];
        return { x: sec(x + aside.x), y: sec(y + aside.y) };
    });
}

/** "XDDD", "xddddddd" and "XD!" are one joke, so a run of one letter counts once and marks do not count. */
function jokeOf(text: string): string {
    const folded = foldChat(text).replace(/(\p{L})\1+/gu, "$1");
    return folded.replace(/[^\p{L}\p{N} ]/gu, "").trim() || folded;
}

interface Wave {
    text: string;
    times: number[];
}

/** The same word from many people is one message with a number on it: nine times "gg" is a wall over the picture. */
function wavesOf(lines: readonly ChatLine[]): Wave[] {
    const waves = new Map<string, Wave>();

    for (const { atSec, text } of lines) {
        const key = jokeOf(text);
        const wave = waves.get(key);

        if (wave) {
            wave.times.push(atSec);
            wave.text = text.length < wave.text.length ? text : wave.text;
        } else {
            waves.set(key, { text, times: [atSec] });
        }
    }

    return [...waves.values()];
}

/** When the number on a message changes, from its first to its last writing. */
function stepsOf(times: readonly number[]): Array<{ atSec: number; count: number }> {
    const first = times[0];
    const last = times.at(-1) ?? first;
    const apart = Math.max(COUNT_STEP.leastSec, (last - first) / (COUNT_STEP.most - 1));
    const steps = [last];

    for (const atSec of times.toReversed()) {
        if (steps[0] - atSec >= apart) {
            steps.unshift(atSec);
        }
    }

    // It comes when the first one was written, also when the next number follows soon.
    const counted = [first, ...steps.filter((atSec) => atSec - first >= COUNT_STEP.leastSec)].map((atSec) => ({
        atSec,
        count: times.filter((time) => time <= atSec).length,
    }));

    // A row that ends before the number may change still ends with all of them, as soon as it may.
    return (counted.at(-1)?.count ?? 0) < times.length
        ? [...counted, { atSec: first + COUNT_STEP.leastSec, count: times.length }]
        : counted;
}

const withCount = (text: string, count: number) => (count > 1 ? `${text}\u00A0×${count}` : text);

const wordWidth = (word: string, size: number) =>
    Math.max(0.01, textBox({ text: word, size, style: "plain", block: { width: 0.95 } }, { x: 0.5, y: 0.5 }).width) *
    1.03;

function linesOf(spike: FactOf<"chat-spike">, viewers: ReadonlySet<string>): ChatLine[] {
    return (spike.messages ?? []).flatMap((message) => {
        const text = withoutNames(message.text, viewers);
        return text && text.length <= MAX_CHARS && !/https?:|www\./u.test(text) ? [{ ...message, text }] : [];
    });
}

interface Storm {
    spike: FactOf<"chat-spike">;
    /** The seconds in which most people write. */
    fromSec: number;
    toSec: number;
}

/** The storm is a gust: the densest seconds of the spike, after the moment that it answers. */
function gustOf(lines: readonly ChatLine[], bestSec: number): { fromSec: number; toSec: number } {
    const starts = lines.map((line) => line.atSec);
    const late = starts.filter((atSec) => atSec >= bestSec);
    const sorted = [...starts].sort((a, b) => a - b);
    const candidates = (late.length >= MIN_SHOWN ? late : starts).sort((a, b) => a - b);
    // The candidates stand in order, so both edges of the window only move on; the earliest of the fullest wins.
    let [first, end, most, fromSec] = [0, 0, -1, candidates[0]];

    for (const atSec of candidates) {
        while (first < sorted.length && sorted[first] < atSec) {
            first++;
        }

        while (end < sorted.length && sorted[end] < atSec + GUST_SEC) {
            end++;
        }

        if (end - first > most) {
            [most, fromSec] = [end - first, atSec];
        }
    }

    return { fromSec, toSec: fromSec + GUST_SEC };
}

/** The most of them that stand in the picture at one second of `during`. */
export function mostAtOnce(items: readonly Taken[], during: { fromSec: number; toSec: number }): number {
    const edges = items
        .flatMap((item): Array<[atSec: number, step: number]> => {
            const [from, to] = [Math.max(item.fromSec, during.fromSec), Math.min(item.toSec, during.toSec)];
            return from < to
                ? [
                      [from, 1],
                      [to, -1],
                  ]
                : [];
        })
        // One that ends at the second in which another begins does not stand beside it.
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [now, most] = [0, 0];

    for (const [, step] of edges) {
        now += step;
        most = Math.max(most, now);
    }

    return most;
}

const spikes = defineFact<Storm>({
    id: "storm",
    phrase: "{people} people or more write at once",
    none: ({ facts }, read) =>
        factsOf(facts, "chat-spike").some((spike) => spike.messages)
            ? `fewer than ${read("people")} people write at once`
            : "the messages of the chat were not saved with their times",
    numbers: [
        {
            param: {
                id: "people",
                label: "How many people must write",
                kind: "number",
                min: 3,
                max: 60,
                step: 1,
                unit: "count",
                default: null,
            },
            value: 10,
            loosest: "least",
        },
    ],
    find: (scene, read) =>
        factsOf(scene.facts, "chat-spike").flatMap((spike) => {
            const lines = linesOf(spike, scene.context.viewers);
            const gust = lines.length > 0 ? gustOf(lines, shapeOf(scene).best?.peakSec ?? 0) : null;
            const count = lines.filter(({ atSec }) => gust && atSec >= gust.fromSec && atSec < gust.toSec).length;
            return gust && count >= MIN_SHOWN && spike.people >= read("people")
                ? [
                      {
                          ...gust,
                          peakSec: gust.fromSec,
                          score: Math.min(1, spike.people / 30),
                          sure: 0.9,
                          say: `${count} messages come in ${GUST_SEC} s`,
                          data: { spike, ...gust },
                      },
                  ]
                : [];
        }),
});

export class ChatStorm extends ClipEffect<typeof PARAMS> {
    readonly id = "chat-storm";
    readonly title = "Chat storm";
    readonly about =
        "At a chat spike the real messages fly in around the person when they were written. Names never show.";
    readonly group = "chat";
    readonly size = "large";
    // One good message says more than twenty. A picture full of flying text is not calm, so only the wild mode has it.
    readonly worth = 0.65;
    readonly needs = ["chat"] as const;
    readonly limits = { perClip: { careful: 0, normal: 0, wild: 1 }, apartSec: 0, notWith: ["chat-punchline"] };
    readonly params = PARAMS;
    // The spike is dated back to what it answers, and the messages are some seconds later.
    readonly when = near(spikes, signal("chat").over(strong(0.2)), CHAT_DELAY_SEC);

    build(moment: Moment, own: Own, scene: Scene): Built | Refused {
        const { facts } = scene;
        const storm = spikes.of(moment);

        if (!storm) {
            return refuse("the chat has no messages there that may stand in the picture");
        }

        const { ops, messages } = stormOf(storm, own, scene);
        const wanted = own.when ? 1 : Math.min(MIN_SHOWN, own.most);

        if (messages < wanted) {
            return refuse("the faces and the captions leave no room for that many messages");
        }

        const from = Number(ops[0].from);
        return {
            ops,
            does: `Show ${messages} chat messages from ${clockAt(from)}, each when it was written and the same words once`,
            fromSec: from,
            toSec: Math.min(facts.durationSec, Math.max(...ops.map((op) => Number(op.to)))),
            quality: Math.min(1, 0.8 + messages / 60),
            values: { when: own.when ?? { fromSec: storm.fromSec, toSec: storm.toSec } },
        };
    }
}

/** The messages at the places where they cover nobody, each from the second in which it was written. */
function stormOf(
    { spike, fromSec: startSec, toSec: endSec }: Storm,
    own: Own,
    { facts, context }: Scene
): { ops: TextOp[]; messages: number } {
    const shown: Taken[] = [];
    const ops: TextOp[] = [];
    let messages = 0;
    // Many small messages need the room below the strict zone; the buttons stay free there too.
    const roomy = (context.safeZone ?? SAFE_ZONE) === SAFE_ZONE ? { ...context, safeZone: LOW_ZONE } : context;
    const fixed = textRoom({
        others: "avoid",
        facts,
        context: roomy,
        zooms: reactionZooms(facts, context),
        taken: [...captionsTaken(facts, context), BUTTONS],
        headTop: 0,
    });
    const isHere = ON_SIDE[own.side] ?? ON_SIDE.around;
    // A person who moves the storm moves every message by the same time.
    const shift = own.when ? own.when.fromSec - startSec : 0;
    const untilSec = own.when?.toSec ?? endSec;
    const among = (box: Taken["box"], live: readonly Taken[]) =>
        live.every(
            (other) =>
                box.x + box.width < other.box.x ||
                other.box.x + other.box.width < box.x ||
                box.y + box.height < other.box.y ||
                other.box.y + other.box.height < box.y
        );

    const lines = linesOf(spike, context.viewers).filter(({ atSec }) => atSec >= startSec && atSec + shift < untilSec);

    for (const [turn, wave] of wavesOf(lines).entries()) {
        const steps = stepsOf(wave.times).map(({ atSec, count }) => ({ atSec: atSec + shift, count }));
        const lastSec = steps.at(-1)?.atSec ?? steps[0].atSec;
        const during = {
            fromSec: steps[0].atSec,
            toSec: Math.min(facts.durationSec, own.when?.toSec ?? facts.durationSec, lastSec + own.stay),
        };
        const live = shown.filter((item) => item.toSec > during.fromSec && item.fromSec < during.toSec);

        if (mostAtOnce(live, during) >= own.most || during.toSec - lastSec < MIN_LIVE_SEC) {
            continue;
        }

        const size = [0.038, 0.045, 0.054][turn % 3] * own.size;
        const full = withCount(wave.text, wave.times.length);
        const longest = full.split(" ").reduce((a, b) => (b.length > a.length ? b : a));
        // A word that is broken in two cannot be read, and neither can a long run of letters made small enough.
        const fitted = sec(Math.min(size, (size * BLOCK) / wordWidth(longest, size)));

        if (fitted < MIN_SIZE) {
            continue;
        }

        const shape = { size: fitted, look: "plate", block: { width: BLOCK, align: "center" } } as const;
        const place = placesFor(turn).find((at) => {
            const text = { ...shape, text: full };
            return isHere(at) && among(textBox(text, at, context.canvas), live) && fixed.free(text, at, during);
        });

        if (!place) {
            continue;
        }

        shown.push({ ...during, box: textBox({ ...shape, text: full }, place, context.canvas) });
        messages += wave.times.length;
        ops.push(
            ...steps.map(
                ({ atSec, count }, index): TextOp => ({
                    op: "text",
                    from: sec(atSec),
                    to: sec(steps[index + 1]?.atSec ?? during.toSec),
                    text: withCount(wave.text, count),
                    ...shape,
                    ...(index === 0 ? { animate: { kind: "slideUp", ms: 350 } } : {}),
                    ...place,
                })
            )
        );
    }

    return { ops, messages };
}

export const chatStorm = new ChatStorm();
