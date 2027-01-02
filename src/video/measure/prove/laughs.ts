import { unzip } from "@genesiscz/utils/fs/unzip";
import type { Span } from "@genesiscz/utils/video/measure/channel";
import { laugh } from "@genesiscz/utils/video/measure/detectors/laugh";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import type { Shown } from "@genesiscz/utils/video/measure/prove/trial";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { joined } from "@genesiscz/utils/video/measure/spans";
import { heardSensor } from "../sensors/heard";
import { collected, collectedPath } from "./collected";
import { filmKey } from "./film-reader";
import type { ProofSet } from "./types";

const ID = "ami";
const ROOT = "https://groups.inf.ed.ac.uk/ami";
const NOTES = "ami_public_manual_1.6.2.zip";
/** Each is another group of four people, in three places. */
const MEETINGS = ["ES2002a", "ES2003a", "ES2005a", "IS1000a", "IS1003b", "TS3003a"] as const;
/** A laugh this long fills most of a window of the classifier. A shorter one is a chuckle, or a mark at a breath. */
const LEAST_SEC = 1;
/** Two marks nearer than this are one laugh of the group. */
const JOIN_SEC = 0.5;

const soundOf = (meeting: string): string => `${meeting}.Mix-Headset.wav`;

/** Where somebody of the group laughs, by the people who wrote the transcripts. */
function marksOf(notes: Map<string, Uint8Array>, meeting: string): Span[] {
    const marks = [...notes]
        .filter(([path]) => path.startsWith(`words/${meeting}.`))
        .flatMap(([, body]) => [...new TextDecoder().decode(body).matchAll(/<vocalsound\b[^>]*type="laugh"[^>]*>/g)])
        .flatMap(([tag]) => {
            const [from, to] = ["starttime", "endtime"].map((name) =>
                Number(new RegExp(`${name}="([\\d.]+)"`).exec(tag)?.[1] ?? Number.NaN)
            );
            return to > from ? [{ fromSec: from, toSec: to + JOIN_SEC }] : [];
        })
        .sort((a, b) => a.fromSec - b.fromSec);
    return joined(marks).map(({ fromSec, toSec }) => ({ fromSec, toSec: toSec - JOIN_SEC }));
}

/** Six meetings of four people each, with the laughs that the transcribers marked. */
export const laughSet: ProofSet = {
    id: "laughs",
    what: "meetings with marked laughs",
    detectors: [laugh.id],
    collected: collected({
        id: ID,
        say: "6 recorded meetings with marked laughs (AMI Meeting Corpus, University of Edinburgh)",
        page: "https://groups.inf.ed.ac.uk/ami/corpus/",
        licence: "CC BY 4.0",
        megabytes: 300,
        files: [
            { path: NOTES, url: `${ROOT}/AMICorpusAnnotations/${NOTES}` },
            ...MEETINGS.map((meeting) => ({
                path: soundOf(meeting),
                url: `${ROOT}/AMICorpusMirror/amicorpus/${meeting}/audio/${soundOf(meeting)}`,
            })),
        ],
    }),
    async shown({ isQuick, signal, onProgress, read }) {
        const notes = unzip(await Bun.file(collectedPath(ID, NOTES)).bytes());
        const shown: Shown[] = [];
        const some = isQuick ? MEETINGS.slice(0, 1) : MEETINGS;

        for (const [i, meeting] of some.entries()) {
            signal?.throwIfAborted();
            onProgress?.(`laughs: ${meeting}`, i / some.length);
            const movie = collectedPath(ID, soundOf(meeting));
            // 16 bits of one channel at 16 kHz.
            const seconds = Bun.file(movie).size / 32_000;
            const range = { fromSec: 0, toSec: seconds };
            const ask = { range, points: [], area: null, speakers: null, wordsFile: null };
            const film = { key: filmKey(meeting, String(seconds)), make: async () => movie };
            const { channels } = await read(heardSensor, film, ask);
            const evidence = gatherEvidence({ channels, words: null, turns: null, cuts: [] });
            const marks = marksOf(notes, meeting);
            const isLong = ({ fromSec, toSec }: Span) => toSec - fromSec >= LEAST_SEC;
            shown.push({
                detector: laugh.id,
                condition: "a meeting, each with a microphone",
                source: "reference",
                person: meeting,
                material: `${ID} ${meeting}`,
                seconds,
                isKeptBack: i % 2 === 1,
                known: marks.filter(isLong).map((mark) => ({ ...mark, value: null })),
                unsure: marks.filter((mark) => !isLong(mark)),
                readings: runDetectors([laugh], evidence, ["sound"]).readings,
            });
        }

        return shown;
    },
};
