import { existsSync } from "node:fs";
import { formatTimecode } from "@genesiscz/utils/format";
import { projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { isCovered } from "./covered";
import { type FactOf, factsOf, readFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { factsPathFor, streamerPath, transcriptPathFor } from "./paths";
import { spansOf } from "./preview";
import { type TrackLine, wordsOfTrack } from "./reader/track";
import { secondIn } from "./stage-movie";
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
            /** Where it plays in the movie that a card shows; null when no second of that movie is known for it. */
            playSec: z.number().nullable().optional(),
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
                // Read off the screen, words can stand together with only a comma or a slash between them.
                .split(/[\s,;:!?/\\|+&()[\]{}"“”„…]+/u)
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
    // A caption line can reach past the moment, and a word out there is not a word of the moment.
    const words = wordsOfTrack(inside).filter((word) => word.fromSec >= fromSec && word.fromSec < toSec);
    const danger = dangerOf({
        words: words.map((word) => ({ atSec: word.fromSec, text: word.text })),
        music: sung.map((line) => ({ fromSec: line.fromSec, toSec: line.toSec })),
        never: neverFor(streamer),
    });
    // A caption that only says "music" is no song with a voice, so captions alone never make it "unknown".
    return danger?.level === "red" ? danger : null;
}

const neverFor = (streamer: string | null): readonly string[] =>
    streamer ? (readStreamerMemory(streamer).words["no-swear"] ?? []) : [];

const known = fileMemory<Danger | null>(MOST_CLIPS);

/** What the edit of the clip leaves to be heard and seen: a muted word is not said, a covered one is not read. */
function asEdited(movie: string) {
    const path = projectPathFor(movie);
    const project = existsSync(path) ? readProject(path) : null;
    const spans = project ? spansOf(project) : null;
    const lanes = (project?.audio.lanes ?? []).filter((lane) => lane.source === "movie");
    const isSilent = lanes.length > 0 && lanes.every((lane) => lane.muted);
    const muted = lanes.flatMap((lane) => lane.mutedRanges ?? []);
    const isPlayed = (atSec: number) => !spans || secondIn(spans, atSec) !== null;
    return {
        isSeen: ({ atSec, box }: FactOf<"screen-text">) =>
            isPlayed(atSec) && !(project && isCovered(project, atSec, box)),
        isHeard: (atSec: number) =>
            !isSilent &&
            isPlayed(atSec) &&
            !muted.some(({ startUs, endUs }) => atSec * 1e6 >= startUs && atSec * 1e6 < endUs),
    };
}

/** A clip, from what its scan heard and read, as its edit is now; the seconds are the ones of its own movie. */
export function dangerOfClip({ movie, streamer }: { movie: string; streamer: string | null }): Danger | null {
    // The words follow the saved fixes, the mutes and cuts the edit, and the words never counted the streamer's list.
    const also = [transcriptPathFor(movie), projectPathFor(movie), ...(streamer ? [streamerPath(streamer)] : [])];
    return (
        known(
            factsPathFor(movie),
            () => {
                const facts = readFacts(movie);

                if (!facts) {
                    return null;
                }

                const { isHeard, isSeen } = asEdited(movie);
                return dangerOf({
                    words: factsOf(facts, "word")
                        .filter((word) => isHeard((word.fromSec + word.toSec) / 2))
                        .map((word) => ({ atSec: word.fromSec, text: word.text })),
                    screen: factsOf(facts, "screen-text")
                        .filter(isSeen)
                        .map((line) => ({ atSec: line.atSec, text: line.text })),
                    music: musicSpans(facts),
                    never: neverFor(streamer),
                });
            },
            also
        ) ?? null
    );
}
