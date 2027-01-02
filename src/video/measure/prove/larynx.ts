import { median } from "@genesiscz/utils/math";
import { seededRandom } from "@genesiscz/utils/stats/random";
import type { Span } from "@genesiscz/utils/video/measure/channel";
import { type Detector, isMissing, type SaidWord, type Turn } from "@genesiscz/utils/video/measure/detector";
import { pause } from "@genesiscz/utils/video/measure/detectors/pause";
import { pitch, pitchPeak } from "@genesiscz/utils/video/measure/detectors/pitch";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { heldTop } from "@genesiscz/utils/video/measure/prove/held-top";
import { MADE_RATE } from "@genesiscz/utils/video/measure/prove/made-voice";
import type { Known, Shown } from "@genesiscz/utils/video/measure/prove/trial";
import type { Reading } from "@genesiscz/utils/video/measure/reading";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { QUIET, silencesOf } from "@genesiscz/utils/video/measure/silence";
import { joined, lengthOf } from "@genesiscz/utils/video/measure/spans";
import { voiceSensor } from "../sensors/voice";
import { type CollectedFile, collected, collectedPath, samplesOf } from "./collected";
import { damagedFilm, SOUND_DAMAGE } from "./damage";
import type { ProofSet } from "./types";

const ID = "ptdb-tug";
const ROOT = "https://www2.spsc.tugraz.at/databases/PTDB-TUG/SPEECH%20DATA";
const SENTENCES = 8;
/** Each speaker reads 189 sentences that nobody else reads; these are spread over them. */
const FIRST_SENTENCE = 453;
const PER_SPEAKER = 189;
const STEP_SEC = 0.01;
/** A consonant without a tone is shorter than this, and a pause between two words is longer. */
const LEAST_PAUSE_SEC = 0.25;
/** A speaker finder puts the edge of a turn this far off. */
const TURN_EDGE_SEC = 0.15;

interface Person {
    name: string;
    sentences: { sound: CollectedFile; pitch: CollectedFile }[];
}

const people: Person[] = (["FEMALE", "MALE"] as const).flatMap((folder) =>
    Array.from({ length: 10 }, (_, i): Person => {
        const name = `${folder[0]}${String(i + 1).padStart(2, "0")}`;
        return {
            name,
            sentences: Array.from({ length: SENTENCES }, (_, k) => {
                const sentence = `${name}_si${FIRST_SENTENCE + i * PER_SPEAKER + 20 * k}`;
                const [sound, reference] = [`mic_${sentence}.wav`, `ref_${sentence}.f0`];
                return {
                    sound: { path: sound, url: `${ROOT}/${folder}/MIC/${name}/${sound}` },
                    pitch: { path: reference, url: `${ROOT}/${folder}/REF/${name}/${reference}` },
                };
            }),
        };
    })
);

/** The first column is the pitch in Hz, 0 where the larynx does not swing; a line for each 10 ms. */
const pitchOfFile = async ({ path }: CollectedFile): Promise<number[]> =>
    (await Bun.file(collectedPath(ID, path)).text())
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => Number(line.trim().split(/\s+/)[0]));

/** The stretches in which the larynx swings, as far as no pause parts them. */
function spokenOf(hz: readonly number[]): Span[] {
    const spans: Span[] = [];

    for (const [i, value] of hz.entries()) {
        if (value <= 0) {
            continue;
        }

        const last = spans[spans.length - 1];
        const fromSec = i * STEP_SEC;

        if (last && fromSec - last.toSec < LEAST_PAUSE_SEC) {
            last.toSec = fromSec + STEP_SEC;
        } else {
            spans.push({ fromSec, toSec: fromSec + STEP_SEC });
        }
    }

    return spans;
}

/** Twenty people read sentences, and electrodes at the larynx say how high the voice is. */
export const larynxSet: ProofSet = {
    id: "larynx",
    what: "people whose voice was measured at the larynx",
    detectors: [pitch.id, pitchPeak.id, pause.id],
    collected: collected({
        id: ID,
        say: "20 people read sentences with electrodes at the larynx (PTDB-TUG, Graz University of Technology)",
        page: "https://www.spsc.tugraz.at/databases-and-tools/ptdb-tug-pitch-tracking-database-from-graz-university-of-technology.html",
        licence: "ODbL 1.0",
        megabytes: 120,
        files: people.flatMap(({ sentences }) => sentences.flatMap((one) => [one.sound, one.pitch])),
    }),
    async shown({ folder, isQuick, signal, onProgress, read }) {
        const shown: Shown[] = [];
        const some = isQuick ? people.filter((_, i) => i % 7 === 0) : people;

        for (const [p, { name, sentences }] of some.entries()) {
            onProgress?.(`larynx: ${name}`, p / some.length);
            const sounds: Float32Array[] = [];
            /** One value for each 10 ms of all sentences. */
            const larynx: number[] = [];

            for (const sentence of sentences) {
                const path = collectedPath(ID, sentence.sound.path);
                const sound = await samplesOf(path, { rate: MADE_RATE, folder, signal });
                const hz = await pitchOfFile(sentence.pitch);
                sounds.push(sound);
                larynx.push(
                    ...Array.from({ length: Math.round(sound.length / MADE_RATE / STEP_SEC) }, (_, i) => hz[i] ?? 0)
                );
            }

            const contour = {
                stepSec: STEP_SEC,
                values: Float64Array.from(larynx, (hz) => (hz > 0 ? hz : Number.NaN)),
            };
            const voiced = larynx.filter((hz) => hz > 0);
            const spoken = spokenOf(larynx);
            const words = spoken.map((span): SaidWord => ({ ...span, text: "...", speaker: "A", estimated: false }));
            const turns = spoken.map((span): Turn => ({ speaker: "A", ...span }));
            /** Two people never speak here, so turns that are too wide hold what stands between them, as in real use. */
            const heardTurns = joined(
                spoken.map(({ fromSec, toSec }) => ({ fromSec: fromSec - TURN_EDGE_SEC, toSec: toSec + TURN_EDGE_SEC }))
            ).map((span): Turn => ({ speaker: "A", ...span }));
            /** The pauses that were read before anything was done to the sound: a room must not change them. */
            let pauses: { known: Known[]; unsure: Span[] } = { known: [], unsure: [] };

            const samples = new Float32Array(sounds.reduce((sum, { length }) => sum + length, 0));
            let at = 0;

            for (const sound of sounds) {
                samples.set(sound, at);
                at += sound.length;
            }

            const seconds = samples.length / MADE_RATE;
            const whole = { fromSec: 0, toSec: seconds };

            for (const [d, damage] of (isQuick ? SOUND_DAMAGE.slice(0, 3) : SOUND_DAMAGE).entries()) {
                // Nearly all the power of a voice is where the larynx swings.
                const spokenSec = voiced.length * STEP_SEC;
                const film = damagedFilm(
                    { samples, seconds, spokenSec },
                    { damage, random: seededRandom(2000 + p), folder, name: `larynx-${name}-${d}` }
                );
                const ask = { range: whole, points: [], area: null, speakers: 1, wordsFile: null };
                const { channels } = await read(voiceSensor, film, ask);
                const check = (
                    detector: Detector,
                    spokenTurns: Turn[],
                    knownOf: (readings: readonly Reading[]) => { known: Known[]; unsure?: Span[] }
                ) => {
                    const evidence = gatherEvidence({ channels, words, turns: spokenTurns, cuts: [] });
                    const { readings, ran } = runDetectors([detector], evidence, ["speaker:A"]);
                    const [answer] = ran;
                    const { known, unsure } = knownOf(readings);
                    return known.length === 0
                        ? []
                        : [
                              {
                                  detector: detector.id,
                                  condition: damage.say,
                                  source: "reference" as const,
                                  person: name,
                                  material: `${ID} ${name}`,
                                  seconds,
                                  // The gates were chosen on the people with an odd number.
                                  isKeptBack: Number(name.slice(1)) % 2 === 0,
                                  known,
                                  unsure,
                                  readings,
                                  ...(answer.answer === "missing"
                                      ? { refused: answer.because ?? "no reason was given" }
                                      : {}),
                              },
                          ];
                };
                shown.push(
                    ...check(pitch, [{ speaker: "A", ...whole }], () => ({
                        known: [{ ...whole, value: median(voiced) ?? 0 }],
                    })),
                    // Nobody marked the highest phrase. What is told of one is checked against the larynx.
                    ...check(pitchPeak, heardTurns, (readings) => ({
                        known: readings
                            .map(({ when }) => ({ ...when, value: heldTop(contour, when) }))
                            .filter(({ value }) => value > 0),
                    })),
                    ...check(pause, turns, (readings) => {
                        if (d > 0) {
                            return pauses;
                        }

                        const known = readings.flatMap(({ when, outcome }) =>
                            outcome.state === "measured" ? [{ ...when, value: outcome.value }] : []
                        );
                        const level = channels.find((channel) => channel.name === "sound.level");
                        const all = level ? silencesOf(level, { turns }, QUIET) : [];
                        // With a little noise a silence that is just too short for a pause can look longer.
                        pauses = { known, unsure: isMissing(all) ? [] : all.filter((one) => lengthOf(one) < 0.3) };
                        return { known: [] };
                    })
                );
            }
        }

        return shown;
    },
};
