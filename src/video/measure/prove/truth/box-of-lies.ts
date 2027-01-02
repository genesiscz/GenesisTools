import { existsSync } from "node:fs";
import { unzip } from "@genesiscz/utils/fs/unzip";
import { wordSpans } from "@genesiscz/utils/recording-editor/transcript-cuts";
import type { SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import type { Statement } from "@genesiscz/utils/video/measure/prove/truth";
import { isInside } from "@genesiscz/utils/video/measure/spans";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { heardSensor } from "../../sensors/heard";
import { voiceSensor } from "../../sensors/voice";
import { collectedPath } from "../collected";
import { filmKey } from "../film-reader";
import { type ElanNote, elanLayers } from "./elan";
import type { TruthSet } from "./types";

const ID = "box-of-lies";
const VIDEOS = Array.from({ length: 25 }, (_, i) => i + 1);
const MARKS = collectedPath(ID, "annotation.zip");
const filmOf = (video: number): string => collectedPath(ID, `video/${String(video).padStart(2, "0")}.mp4`);
const SPEAKERS = ["Host", "Guest"] as const;
type Speaker = (typeof SPEAKERS)[number];
const HOST = "the host";
/** Two guests came twice: the second video belongs to the person of the first. */
const SAME_GUEST: Readonly<Record<number, number>> = { 9: 8, 12: 11 };

function talkOf(layers: ReadonlyMap<string, ElanNote[]>): { turns: Turn[]; words: SaidWord[] } {
    const said = SPEAKERS.flatMap((speaker) =>
        (layers.get(`${speaker}_verbal`) ?? []).filter(({ text }) => text !== "").map((note) => ({ ...note, speaker }))
    ).sort((a, b) => a.fromSec - b.fromSec);
    return {
        turns: said.map(({ speaker, fromSec, toSec }) => ({ speaker, fromSec, toSec })),
        words: said.flatMap(({ speaker, text, fromSec, toSec }) =>
            wordSpans({ text, start: fromSec, end: toSec }).map(({ word, start, end }) => ({
                text: word,
                fromSec: start,
                toSec: end,
                estimated: true,
                speaker,
            }))
        ),
    };
}

/** A stretch that is called a lie or truthful belongs to whoever describes an object there, from the first word to the last. */
function statementsOf(layers: ReadonlyMap<string, ElanNote[]>, turns: readonly Turn[]): Statement[] {
    const rounds = layers.get("Describer_Object") ?? [];
    return (layers.get("Veracity_description") ?? []).flatMap((mark): Statement[] => {
        const middle = (mark.fromSec + mark.toSec) / 2;
        const describer = rounds.find((round) => isInside(round, middle))?.text;
        const speaker = SPEAKERS.find((one): one is Speaker => one === describer);
        const own = turns.filter(
            (turn) => turn.speaker === speaker && turn.toSec > mark.fromSec && turn.fromSec < mark.toSec
        );

        if (!speaker || own.length === 0) {
            return [];
        }

        return [
            {
                speaker,
                truth: mark.text === "lie" ? "lie" : "true",
                fromSec: Math.max(mark.fromSec, Math.min(...own.map(({ fromSec }) => fromSec))),
                toSec: Math.min(mark.toSec, Math.max(...own.map(({ toSec }) => toSec))),
            },
        ];
    });
}

/** Soldner and others, 2019. Only for a private test: no licence was found, so nothing of it is in the product. */
export const boxOfLies: TruthSet = {
    id: ID,
    what: "guests and the host of a game show who describe a hidden object (Box of Lies, English)",
    limits: [
        "The audience laughs under the speech. Where that is heard the meter refuses, as it does for any video, and the softer laughter stays in the number.",
        "It is a game: nothing is at stake, and everybody expects lies.",
        "The set is never used to repair a rule.",
    ],
    missing() {
        const wanted = [MARKS, ...VIDEOS.map(filmOf)].filter((path) => !existsSync(path));
        return wanted.length === 0
            ? null
            : `${wanted.length} files are missing, the first is ${wanted[0]}. The annotation is the zip of https://lit.eecs.umich.edu/downloads.html, and its README names the videos.`;
    },
    groups: { guests: (person) => person !== HOST, "the host": (person) => person === HOST },
    async sittings({ read, signal, onProgress }) {
        const files = unzip(await Bun.file(MARKS).bytes());
        const sittings = [];

        for (const [i, video] of VIDEOS.entries()) {
            signal?.throwIfAborted();
            onProgress?.(`${ID}: video ${video}`, i / VIDEOS.length);
            const marks = [...files].find(([path]) => path.endsWith(`/${video}.BoL.An.Tr.eaf`))?.[1];

            if (!marks) {
                throw new Error(`the annotation has no file for video ${video}`);
            }

            const layers = elanLayers(new TextDecoder().decode(marks));
            const { turns, words } = talkOf(layers);
            const statements = statementsOf(layers, turns);
            const movie = filmOf(video);
            const last = Math.max(...turns.map(({ toSec }) => toSec));
            const film = { key: filmKey(movieMark(movie) ?? ""), make: async () => movie };
            const range = { fromSec: 0, toSec: Math.ceil(last) };
            const ask = { range, points: [], area: null, speakers: 2, wordsFile: null };
            // The laughter too, because the pitch of a speaker is read without it.
            const voice = await read(voiceSensor, film, ask);
            const heard = await read(heardSensor, film, ask);
            const channels = [...voice.channels, ...heard.channels];
            sittings.push({
                personOf: { Host: HOST, Guest: `guest ${SAME_GUEST[video] ?? video}` },
                evidence: gatherEvidence({ channels, words, turns, cuts: [] }),
                statements,
            });
        }

        return sittings;
    },
};
