import { type Channel, type Clock, timeAt } from "@genesiscz/utils/video/measure/channel";
import type { SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { exchangesOf } from "@genesiscz/utils/video/measure/exchange";
import { marksFrom, type Writer } from "@genesiscz/utils/video/measure/marks";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { metersOf } from "./meter";
import type { Analysis } from "./store";

/**
 * A made interview of eight questions for the tests and for pictures of the window. The voice is high in the third
 * answer, and something is not remembered there. Nobody said any of it.
 */

const STEP = 0.02;
const LONG_SEC = 40;

const ASKED: ReadonlyArray<[question: string, answer: string]> = [
    [
        "Where were you on that day?",
        "We went by car to the lake and came back in the evening with all of our friends and the dog.",
    ],
    [
        "Who came with you to the lake?",
        "My brother came with his two children and a friend from work whom I have known for years.",
    ],
    [
        "What time did you leave the house?",
        "I don't remember that day very well but I think that we left some time after breakfast.",
    ],
    [
        "What did you have for lunch there?",
        "We bought some bread and cheese on the way and ate it in the grass next to the water.",
    ],
    [
        "How was the weather in the afternoon?",
        "It was warm until about four and then the wind came up so we packed our things and left.",
    ],
    [
        "Which way did you drive back home?",
        "We took the old road along the river because there is less traffic on it on a Sunday evening.",
    ],
    [
        "Did you stop anywhere on the way?",
        "We stopped once at a petrol station near the bridge and the children wanted to have ice cream.",
    ],
    [
        "When did you get home that evening?",
        "We were home before nine because the children had to go to bed and my brother drove on.",
    ],
];

export const madeAnalysis: Analysis = {
    version: 1,
    id: "made-interview",
    movie: { path: "/made/interview.mp4", mark: "1", durationSec: LONG_SEC * ASKED.length },
    range: { fromSec: 0, toSec: LONG_SEC * ASKED.length },
    recipe: "speaker",
    people: { B: { name: "Guest" } },
    speakers: 2,
    wordsFile: null,
    points: [],
    area: null,
    lengths: [],
    baselines: {},
    shown: [],
};

const spoken = (text: string, speaker: string, fromSec: number): SaidWord[] =>
    text.split(" ").map((one, i) => ({
        text: one,
        speaker,
        fromSec: fromSec + i * 0.4,
        toSec: fromSec + i * 0.4 + 0.35,
        estimated: false,
    }));

const SPEAKS_SEC = 30;

function voiceOf(): Channel[] {
    const count = Math.round((LONG_SEC * ASKED.length) / STEP);
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.04 };
    const channel = (name: "voice.pitch" | "sound.level", noise: number, at: (sec: number) => number): Channel => ({
        name,
        of: "sound",
        clock,
        values: Float64Array.from({ length: count }, (_, i) => at(timeAt(clock, i))),
        noise,
    });
    return [
        channel("sound.level", 1, (sec) =>
            sec % LONG_SEC < 4 || sec % LONG_SEC > 5 ? -24 + 8 * Math.sin(sec * 3.1) : -62
        ),
        channel("voice.pitch", 1, (sec) => (sec >= 85 && sec < 115 ? 150 : 120) + 6 * Math.sin(sec * 2.1)),
    ];
}

/** `by` wrote the answers about a fair comparison, and `agreed` says whether a person agreed with them. */
export function madeInterview(by: Writer = { kind: "person" }, agreed = false) {
    const turns: Turn[] = [];
    const words: SaidWord[] = [];

    for (const [i, [question, answer]] of ASKED.entries()) {
        const at = LONG_SEC * i;
        turns.push(
            { speaker: "A", fromSec: at, toSec: at + 4 },
            { speaker: "B", fromSec: at + 5, toSec: at + 5 + SPEAKS_SEC }
        );
        words.push(...spoken(question, "A", at), ...spoken(answer, "B", at + 5));
    }

    const evidence = gatherEvidence({ channels: voiceOf(), words, turns });
    const file = runDetectors(DETECTORS, evidence, ["speaker:A", "speaker:B", "sound"]);
    const talk = { turns, words, exchanges: exchangesOf(words, turns), evidence };
    const yes = Object.fromEntries(
        ["same-sitting", "clean-sound", "same-talk", "same-topic", "same-stakes", "same-effort"].map((id) => [
            id,
            { answer: "yes" as const, because: "made", by, at: "", agreed },
        ])
    );
    const { marks } = marksFrom(
        [{ property: "can-be-checked", quotes: [{ quote: "a petrol station near the bridge" }] }],
        words,
        { kind: "model", model: "made-model" }
    );
    const notes = { fairness: { "speaker:B": yes }, marks, judgements: [] };
    const metered = metersOf({ file, talk, notes, tested: { moments: 0, people: 0, hitRate: null } });
    return { analysis: madeAnalysis, file, notes, metered, evidence };
}
