import { median } from "@genesiscz/utils/math";
import { seededRandom } from "@genesiscz/utils/stats/random";
import type { Subject } from "@genesiscz/utils/video/measure/channel";
import type { Detector, SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";
import { gap } from "@genesiscz/utils/video/measure/detectors/gap";
import { pace } from "@genesiscz/utils/video/measure/detectors/pace";
import { pause } from "@genesiscz/utils/video/measure/detectors/pause";
import { pitch, pitchPeak } from "@genesiscz/utils/video/measure/detectors/pitch";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { heldTop } from "@genesiscz/utils/video/measure/prove/held-top";
import { MADE_VOICES, type MadeSpeech, madeSpeech } from "@genesiscz/utils/video/measure/prove/made-voice";
import type { Known, Shown } from "@genesiscz/utils/video/measure/prove/trial";
import type { Reading } from "@genesiscz/utils/video/measure/reading";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { voiceSensor } from "../sensors/voice";
import { damagedFilm, SOUND_DAMAGE } from "./damage";
import type { ProofSet } from "./types";

/** So long that each speaker has the 21 stretches of speech that a top of the pitch is compared with. */
const SECONDS = 240;
/** A transcriber puts the edge of a word this far off, and a speaker finder the edge of a turn. */
const WORD_EDGE_SEC = 0.04;
const TURN_EDGE_SEC = 0.15;
/** What is known of one speaker, for each detector. */
function knownOf(made: MadeSpeech, speaker: string, { id }: Detector, readings: readonly Reading[]): Known[] {
    const silences = (kind: "pause" | "gap") =>
        made.silences
            .filter((one) => one.kind === kind && one.speaker === speaker)
            .map(({ fromSec, toSec }) => ({ fromSec, toSec, value: toSec - fromSec }));
    const whole = { fromSec: 0, toSec: made.seconds };
    const contour = made.pitchOf(speaker);

    switch (id) {
        case "pause":
            return silences("pause");
        case "gap":
            return silences("gap");
        case "pitch":
            return [{ ...whole, value: median(Array.from(contour.values).filter((hz) => !Number.isNaN(hz))) ?? 0 }];
        case "pitch-peak": {
            // The raised phrase has to be found. Every other phrase has a top too, so what is told of one can be checked.
            const raised = made.raised.filter((one) => one.speaker === speaker);
            const others = readings
                .map(({ when }) => when)
                .filter((when) => !raised.some((one) => one.fromSec < when.toSec && one.toSec > when.fromSec));
            return [...raised, ...others]
                .map(({ fromSec, toSec }) => ({ fromSec, toSec, value: heldTop(contour, { fromSec, toSec }) }))
                .filter(({ value }) => value > 0);
        }
        case "pace": {
            const said = made.words.filter((word) => word.speaker === speaker);
            // Between two words of a phrase there is no time that the rule calls a pause.
            const spoken = made.words
                .filter((word) => word.speaker === speaker)
                .reduce((sum, { fromSec, toSec }, i) => {
                    const before = said[i - 1];
                    const joins = before && fromSec - before.toSec < 0.25 ? fromSec - before.toSec : 0;
                    return sum + toSec - fromSec + joins;
                }, 0);
            return [{ ...whole, value: (60 * said.length) / spoken }];
        }
        default:
            throw new Error(`No value is known for ${id} in a made voice`);
    }
}

const DETECTORS = [pitch, pitchPeak, pause, gap, pace] as const;

/** Twelve conversations of two made voices: everybody speaks in two of them, once as the first and once as the second. */
export const voices: ProofSet = {
    id: "voices",
    what: "made voices",
    detectors: DETECTORS.map(({ id }) => id),
    async shown({ folder, isQuick, signal, onProgress, read }) {
        const shown: Shown[] = [];
        const people = isQuick ? 3 : MADE_VOICES.length;
        const damages = isQuick ? SOUND_DAMAGE.slice(0, 3) : SOUND_DAMAGE;

        for (const [d, damage] of damages.entries()) {
            onProgress?.(`voices: ${damage.say}`, d / damages.length);

            for (let i = 0; i < people; i++) {
                signal?.throwIfAborted();
                const random = seededRandom(1000 + i);
                // Half the list away, so that a low voice talks with a high one.
                const pair = { A: MADE_VOICES[i], B: MADE_VOICES[(i + 5) % MADE_VOICES.length] };
                const made = madeSpeech({ seconds: SECONDS, voices: pair, random });
                const spokenSec = made.turns.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
                const name = `voices-${d}-${pair.A.name}-${pair.B.name}`;
                const film = damagedFilm({ ...made, spokenSec }, { damage, random, folder, name });
                const off = (most: number) => most * (2 * random() - 1);
                const words = made.words.map(
                    (word): SaidWord => ({
                        ...word,
                        fromSec: word.fromSec + off(WORD_EDGE_SEC),
                        toSec: word.toSec + off(WORD_EDGE_SEC),
                    })
                );
                const turns = made.turns.map(
                    (turn): Turn => ({
                        ...turn,
                        fromSec: turn.fromSec + off(TURN_EDGE_SEC),
                        toSec: turn.toSec + off(TURN_EDGE_SEC),
                    })
                );
                const { channels } = await read(voiceSensor, film, {
                    range: { fromSec: 0, toSec: SECONDS },
                    points: [],
                    area: null,
                    speakers: 2,
                    wordsFile: null,
                });
                const evidence = gatherEvidence({ channels, words, turns, cuts: [] });

                for (const [speaker, voice] of Object.entries(pair)) {
                    const of: Subject = `speaker:${speaker}`;

                    for (const detector of DETECTORS) {
                        const { readings, ran } = runDetectors([detector], evidence, [of]);
                        const [answer] = ran;
                        shown.push({
                            detector: detector.id,
                            condition: damage.say,
                            source: "made",
                            person: voice.name,
                            material: name,
                            seconds: SECONDS,
                            isKeptBack: false,
                            known: knownOf(made, speaker, detector, readings),
                            readings,
                            ...(answer.answer === "missing"
                                ? { refused: answer.because ?? "no reason was given" }
                                : {}),
                        });
                    }
                }
            }
        }

        return shown;
    },
};
