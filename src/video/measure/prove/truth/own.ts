import { existsSync } from "node:fs";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { filmPath, listFilms, loadAnswers, passesPath, testsPath, wordsPath } from "../../answers/film";
import { readoutCommand } from "../../name";
import { heardSensor } from "../../sensors/heard";
import { voiceSensor } from "../../sensors/voice";
import { wordsSensor } from "../../sensors/words";
import { filmKey } from "../film-reader";
import type { TruthSet } from "./types";

const SPEAKER = "A";

/** The command that writes the words of a recording into its folder. Nothing here starts it. */
export const transcribeOwn = (id: string): string =>
    `tools transcribe "${filmPath(id)}" --local --lang ${loadAnswers(id)?.language ?? "en"} --format json -o "${wordsPath(id)}"`;

const withoutWords = (): string[] => listFilms().filter((id) => !existsSync(wordsPath(id)));

/** The recordings of "readout answers": one person, and a card said before each answer whether it is a lie. */
export const ownAnswers: TruthSet = {
    id: "own",
    what: "your own short answers, where a card asked for the truth or a lie",
    get limits() {
        return [
            "It is one person, so the numbers say nothing about anybody else.",
            "The lies were asked for and nothing was at stake.",
            ...withoutWords().map(
                (id) => `Recording ${id} has no words yet, so the clues of the words say nothing: ${transcribeOwn(id)}`
            ),
        ];
    },
    missing: () => (listFilms().length > 0 ? null : `Film your answers first: ${readoutCommand("answers")}`),
    groups: { you: () => true },
    testsIn: testsPath,
    async sittings({ read, signal, onProgress }) {
        const ids = listFilms();
        const sittings = [];

        for (const [i, id] of ids.entries()) {
            signal?.throwIfAborted();
            onProgress?.(`own: recording ${id}`, i / ids.length);
            // What the speaker did not do as the card said is neither a truth nor a lie.
            const answers = (loadAnswers(id)?.answers ?? []).filter(({ isAsCard }) => isAsCard);

            if (answers.length === 0) {
                continue;
            }

            const movie = filmPath(id);
            const film = { key: filmKey(movieMark(movie) ?? ""), make: async () => movie, keepIn: passesPath(id) };
            const ask = {
                range: { fromSec: 0, toSec: Math.ceil(Math.max(...answers.map(({ toSec }) => toSec))) },
                points: [],
                area: null,
                speakers: 1,
                wordsFile: existsSync(wordsPath(id)) ? wordsPath(id) : null,
            };
            const voice = await read(voiceSensor, film, ask);
            const heard = await read(heardSensor, film, ask);
            const said = ask.wordsFile ? await read(wordsSensor, film, ask) : null;
            const turns = answers.map(({ fromSec, toSec }) => ({ speaker: SPEAKER, fromSec, toSec }));
            sittings.push({
                personOf: { [SPEAKER]: "you" },
                evidence: gatherEvidence({
                    channels: [...voice.channels, ...heard.channels],
                    words: said?.words?.map((word) => ({ ...word, speaker: SPEAKER })) ?? null,
                    turns,
                    cuts: [],
                }),
                statements: answers.map(({ asks, truth, fromSec, toSec }) => ({
                    speaker: SPEAKER,
                    truth,
                    fromSec,
                    toSec,
                    question: asks,
                })),
            });
        }

        return sittings;
    },
};
