import { type Built, ClipEffect } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type FactsFile, factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { gameSoundHint } from "../voice";
import { sec } from "./make";
import { MOVIE_SOUND } from "./music-out";

/** Music of one piece can dip below the score for a moment. */
const JOIN_SEC = 1.6;

const PARAMS = defineParams([
    {
        id: "action",
        label: "What to do about it",
        kind: "choice",
        options: [
            { id: "tell", title: "Only tell me" },
            { id: "mute", title: "Silence while the music plays" },
        ],
        default: "tell",
        main: true,
    },
]);

interface Span {
    fromSec: number;
    toSec: number;
}

function musicParts(facts: FactsFile, least: number): Span[] {
    const spans: Span[] = [];

    for (const sound of factsOf(facts, "sound")
        .filter((fact) => fact.label === "music" && fact.score >= least)
        .sort((a, b) => a.fromSec - b.fromSec)) {
        const last = spans.at(-1);

        if (last && sound.fromSec - last.toSec <= JOIN_SEC) {
            last.toSec = Math.max(last.toSec, sound.toSec);
        } else {
            spans.push({ fromSec: sound.fromSec, toSec: sound.toSec });
        }
    }

    return spans.map((span) => ({ ...span, toSec: Math.min(span.toSec, facts.durationSec) }));
}

const total = (spans: readonly Span[]) => spans.reduce((sum, span) => sum + span.toSec - span.fromSec, 0);

/** The stretches of music, and what the hint says of those same ones. */
interface Heard {
    spans: Span[];
    hint: string;
}

const playing = defineFact<Heard>({
    id: "music-for-long",
    phrase: "music plays for {seconds} s or more, and the sound is {sure} music or more",
    none: "music does not play for long enough",
    numbers: [
        {
            param: {
                id: "seconds",
                label: "How long music must play",
                kind: "number",
                min: 1,
                max: 60,
                step: 1,
                unit: "seconds",
                default: null,
            },
            value: 5,
            loosest: "least",
        },
        {
            param: {
                id: "sure",
                label: "How clearly it must be music",
                kind: "number",
                min: 0.2,
                max: 0.95,
                step: 0.05,
                unit: "percent",
                default: null,
            },
            value: 0.4,
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        const spans = musicParts(facts, read("sure"));
        return total(spans) >= read("seconds")
            ? [
                  {
                      fromSec: spans[0].fromSec,
                      toSec: spans.at(-1)?.toSec ?? facts.durationSec,
                      peakSec: spans[0].fromSec,
                      score: 1,
                      sure: 1,
                      say: "music plays",
                      data: { spans, hint: gameSoundHint(facts, { least: read("sure"), pieces: spans }) },
                  },
              ]
            : [];
    },
});

/** It says that music plays and for how long. Which song it is, nothing here can know. */
export class MusicWarning extends ClipEffect<typeof PARAMS> {
    readonly id = "music-warning";
    readonly title = "Music plays";
    readonly about = "Warns when music plays for more than a few seconds. It does not know which song it is.";
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly params = PARAMS;
    readonly when = playing;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts }: Scene): Built {
        const heard = playing.of(moment);
        const spans = heard?.spans ?? [{ fromSec: moment.fromSec, toSec: facts.durationSec }];
        // The sum is the one of the seconds that stand in the sentence, so that anybody can add them up.
        const inSeconds = spans.map((span) => ({
            fromSec: Math.round(span.fromSec),
            toSec: Math.max(Math.round(span.fromSec) + 1, Math.round(span.toSec)),
        }));
        const where = inSeconds.map((span) => `${span.fromSec} to ${span.toSec} s`).join(", ");
        return {
            ops:
                own.action === "mute"
                    ? spans.map(({ fromSec, toSec }) => ({
                          op: "audioMute",
                          id: MOVIE_SOUND,
                          from: sec(fromSec),
                          to: sec(toSec),
                      }))
                    : [],
            does: "",
            reason: `Music plays for ${total(inSeconds)} of ${facts.durationSec.toFixed(0)} s (${where}). The app does not know which song; a known one can get the post muted or blocked.${heard?.hint ?? gameSoundHint(facts)}`,
            toSec: spans.at(-1)?.toSec,
        };
    }
}

export const musicWarning = new MusicWarning();
