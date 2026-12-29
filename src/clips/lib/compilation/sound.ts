import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { type TranscriptSegment, transcriptFileSchema } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { transcriptPathFor } from "../paths";
import type { PartPlan } from "./parts";
import type { BuiltPart } from "./types";

/**
 * The words of the whole movie: the words of every clip at the times where they play in it. The renderer lowers the music
 * under each line of the transcript beside a movie, so this is what makes the music go down under every voice.
 */

export interface SpokenPart {
    /** Where the part starts in the whole movie. */
    fromSec: number;
    /** The stretches of the clip's own movie that play in the part, in their order. */
    plays: BuiltPart["plays"];
    /** In the time of the clip's own movie. */
    lines: readonly TranscriptSegment[];
}

export function spokenLines(parts: readonly SpokenPart[]): TranscriptSegment[] {
    const said: TranscriptSegment[] = [];

    for (const { fromSec, plays, lines } of parts) {
        let atSec = fromSec;

        for (const play of plays) {
            const moved = (second: number) =>
                atSec + (Math.min(Math.max(second, play.fromSec), play.toSec) - play.fromSec) / play.speed;

            for (const line of lines) {
                if (line.end <= play.fromSec || line.start >= play.toSec) {
                    continue;
                }

                const kept = line.words?.filter((word) => word.end > play.fromSec && word.start < play.toSec);
                const words = kept?.map((word) => ({ ...word, start: moved(word.start), end: moved(word.end) }));
                said.push({
                    ...line,
                    text: textOf(line, { play, kept }),
                    start: moved(line.start),
                    end: moved(line.end),
                    ...(words ? { words } : {}),
                });
            }

            atSec += (play.toSec - play.fromSec) / play.speed;
        }
    }

    return said.sort((one, other) => one.start - other.start);
}

/** A line that a cut took words from says the ones that play. Without word times nobody knows which they are. */
function textOf(
    line: TranscriptSegment,
    { play, kept }: { play: BuiltPart["plays"][number]; kept: TranscriptSegment["words"] }
): string {
    if (line.start >= play.fromSec && line.end <= play.toSec) {
        return line.text;
    }

    if (!kept) {
        return UNHEARD;
    }

    if (kept.length === line.words?.length) {
        return line.text;
    }

    return kept.length > 0 ? kept.map((word) => ("word" in word ? word.word : word.text).trim()).join(" ") : UNHEARD;
}

/** The words that were heard in a movie, or none: a clip without them is not listened to here. */
export function linesBeside(movie: string): TranscriptSegment[] {
    const path = transcriptPathFor(movie);

    if (!existsSync(path)) {
        return [];
    }

    const parsed = transcriptFileSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data.segments : [];
}

/** A line with nothing to read: the renderer lowers the music under it, and nobody sees a word that was not heard. */
const UNHEARD = "\u2063";

/**
 * A clip without words is still somebody talking more often than not, so the music stays low under the whole of it. Only
 * this file says so; the words of the clip are not touched.
 */
function orAllOfIt(lines: TranscriptSegment[], plays: BuiltPart["plays"]): TranscriptSegment[] {
    return lines.length > 0
        ? lines
        : plays.map(({ fromSec, toSec }) => ({ start: fromSec, end: toSec, text: UNHEARD }));
}

/** Writes the words beside the joined movie. It writes only when they changed, because the editor watches its files. */
export function writeWholeWords(movie: string, parts: readonly BuiltPart[], plans: readonly PartPlan[]): void {
    const spoken = parts.flatMap(({ entry, fromSec, plays }): SpokenPart[] => {
        const source = plans.find((plan) => plan.entry.id === entry)?.edit?.source.video;
        return source ? [{ fromSec, plays, lines: orAllOfIt(linesBeside(source), plays) }] : [];
    });
    const path = transcriptPathFor(movie);
    const text = `${SafeJSON.stringify({ segments: spokenLines(spoken) }, null, 2)}\n`;

    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
        atomicWriteFileSync(path, text);
    }
}
