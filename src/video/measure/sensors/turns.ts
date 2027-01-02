import { samplesOf } from "@app/clips/lib/word-sound";
import { diarizeLocal } from "@genesiscz/utils/ai/local/runtimes/sherpa/diarize";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { WORD_TIMES_RATE } from "@genesiscz/utils/audio/word-times";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import type { Span } from "@genesiscz/utils/video/measure/channel";
import type { Turn } from "@genesiscz/utils/video/measure/detector";
import { readoutCommand } from "../name";
import type { Sensor } from "./types";

const idOf = (index: number): string => String.fromCharCode("A".charCodeAt(0) + index);

/** Finds who speaks when in the sound of a span; times are seconds of the movie. Speakers are A, B, … as they appear. */
async function speakersOfSound(movie: string, range: Span, speakers: number, signal?: AbortSignal): Promise<Turn[]> {
    const samples = await samplesOf(movie, signal);
    const part = samples.subarray(
        Math.round(range.fromSec * WORD_TIMES_RATE),
        Math.round(range.toSec * WORD_TIMES_RATE)
    );
    const found = await diarizeLocal(wavOfPcm16(pcm16([part]), WORD_TIMES_RATE), { speakers });
    const ids = new Map<string, string>();
    return [...found]
        .sort((a, b) => a.start - b.start)
        .map(({ start, end, speaker }) => {
            const id = ids.get(speaker) ?? idOf(ids.size);
            ids.set(speaker, id);
            return { speaker: id, fromSec: range.fromSec + start, toSec: range.fromSec + end };
        });
}

export interface TurnsDeps {
    find: typeof speakersOfSound;
}

export function turnsSensor({ find }: TurnsDeps = { find: speakersOfSound }): Sensor {
    return {
        id: "turns",
        version: 1,
        key: ({ speakers }) => String(speakers),
        guess: { workPerMinute: 6 },
        async ready({ movie, ask }) {
            return ask.speakers === null
                ? {
                      ready: false,
                      because: "nobody said how many people speak",
                      command: `${readoutCommand("run")} "${movie}" --speakers 1`,
                  }
                : { ready: true };
        },
        async run({ movie, ask, signal }) {
            const { range, speakers } = ask;

            if (speakers === null) {
                throw new Error("nobody said how many people speak");
            }

            if (speakers === 1) {
                return { clock: null, channels: [], turns: [{ speaker: idOf(0), ...range }] };
            }

            const turns = await heavyTurn("finding who speaks", () => find(movie, range, speakers, signal), { signal });

            if (turns.length === 0) {
                throw new Error(
                    "the local speaker finder answered no turn, which means that it could not run; the day log says why"
                );
            }

            return { clock: null, channels: [], turns };
        },
    };
}
