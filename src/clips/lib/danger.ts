import { formatTimecode } from "@genesiscz/utils/format";
import { z } from "zod";
import { factsOf, readFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { factsPathFor } from "./paths";
import { type TrackLine, wordsOfTrack } from "./reader/track";
import { readStreamerMemory } from "./streamer-memory";
import { bare, isSlur, maskedWord } from "./swears";
import { musicSpans } from "./voice";

/** Where a dangerous word was found. */
export const DANGER_PLACES = ["speech", "song", "screen"] as const;

/**
 * What can get a channel punished. "red" has a word that was found. "unknown" is a song with a voice whose words nobody
 * checked. Null means that nothing was found, which is not the same as clean, so a page then says nothing at all.
 */
export const dangerSchema = z.object({
    level: z.enum(["red", "unknown"]),
    say: z.string(),
    marks: z.array(
        z.object({
            atSec: z.number(),
            /** The word as a page may show it. */
            masked: z.string(),
            where: z.enum(DANGER_PLACES),
        })
    ),
});
export type Danger = z.infer<typeof dangerSchema>;
type Mark = Danger["marks"][number];

export interface DangerInput {
    words: ReadonlyArray<{ atSec: number; text: string }>;
    screen?: ReadonlyArray<{ atSec: number; text: string }>;
    /** Where music or singing sounds. */
    music?: ReadonlyArray<{ fromSec: number; toSec: number }>;
    /** Words that this streamer's clips never count as rude. */
    never?: readonly string[];
}

const MOST_CLIPS = 700;
/** Less music than this is a jingle, not a song whose words could matter. */
const LEAST_SONG_SEC = 5;
export const DANGER_WAYS_OUT = "Way out: hide the sound there, drop the music, or leave it.";

const clock = (sec: number) => formatTimecode(Math.max(0, sec), { hours: "auto" });
const PLACE: Record<Mark["where"], string> = {
    speech: "is said",
    song: "sounds in a song",
    screen: "stands on screen",
};

export function dangerOf({ words, screen = [], music = [], never = [] }: DangerInput): Danger | null {
    const inMusic = (atSec: number) => music.some(({ fromSec, toSec }) => atSec >= fromSec && atSec < toSec);
    const found = (list: DangerInput["words"], where: (atSec: number) => Mark["where"]): Mark[] =>
        list.flatMap(({ atSec, text }) =>
            text
                .split(/\s+/u)
                .filter((word) => isSlur(word, never))
                .map((word) => ({ atSec, masked: maskedWord(bare(word)), where: where(atSec) }))
        );
    const marks = [
        ...found(words, (atSec) => (inMusic(atSec) ? "song" : "speech")),
        ...found(screen, () => "screen"),
    ].sort((a, b) => a.atSec - b.atSec);

    if (marks.length > 0) {
        const [first] = marks;
        const more = marks.length > 1 ? `, and ${marks.length - 1} more` : "";
        const say = `A slur, "${first.masked}", ${PLACE[first.where]} at ${clock(first.atSec)}${more}. ${DANGER_WAYS_OUT}`;
        return { level: "red", say, marks };
    }

    const seconds = music.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);

    if (seconds < LEAST_SONG_SEC) {
        return null;
    }

    const say = `Music plays from ${clock(music[0].fromSec)} for ${Math.round(seconds)} s in all. If somebody sings there, nobody checked the words.`;
    return { level: "unknown", say, marks: [] };
}

/** A moment of a recording, from its captions: their seconds are the ones of the recording. */
export function dangerOfLines(
    lines: readonly TrackLine[],
    { fromSec, toSec }: { fromSec: number; toSec: number },
    streamer: string | null
): Danger | null {
    const inside = lines.filter((line) => line.toSec > fromSec && line.fromSec < toSec);
    const sung = inside.filter((line) => line.text.includes("♪") || line.marks.some(({ kind }) => kind === "music"));
    const danger = dangerOf({
        words: wordsOfTrack(inside).map((word) => ({ atSec: word.fromSec, text: word.text })),
        music: sung.map((line) => ({ fromSec: line.fromSec, toSec: line.toSec })),
        never: neverFor(streamer),
    });
    // A caption that only says "music" is no song with a voice, so captions alone never make it "unknown".
    return danger?.level === "red" ? danger : null;
}

const neverFor = (streamer: string | null): readonly string[] =>
    streamer ? (readStreamerMemory(streamer).words["no-swear"] ?? []) : [];

const known = fileMemory<Danger | null>(MOST_CLIPS);

/** A clip, from what its scan heard and read; the seconds are the ones of its own movie. */
export function dangerOfClip({ movie, streamer }: { movie: string; streamer: string | null }): Danger | null {
    return (
        known(factsPathFor(movie), () => {
            const facts = readFacts(movie);

            if (!facts) {
                return null;
            }

            return dangerOf({
                words: factsOf(facts, "word").map((word) => ({ atSec: word.fromSec, text: word.text })),
                screen: factsOf(facts, "screen-text").map((line) => ({ atSec: line.atSec, text: line.text })),
                music: musicSpans(facts),
                never: neverFor(streamer),
            });
        }) ?? null
    );
}
