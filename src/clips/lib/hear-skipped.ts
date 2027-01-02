import { rmSync } from "node:fs";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { SpokenLine } from "./heard-words";

/**
 * The model of this Mac works on 30 seconds at once. When such a piece starts with shouting or the sound of a game, it
 * can answer with the end of the piece only, and the sentences before are gone. Heard alone, the same part has its words.
 */

/** People pause for less than this. */
const SKIPPED_SEC = 4;
/** The site has to hold so many words in the gap. Without them nobody spoke there. */
const LEAST_WORDS = 4;

export interface SkippedPart {
    from: number;
    to: number;
}

export function skippedParts({
    siteStarts,
    heard,
    durationSec,
}: {
    /** When each word of the site starts. */
    siteStarts: readonly number[];
    heard: readonly SpokenLine[];
    durationSec: number;
}): SkippedPart[] {
    const isSkipped = (from: number, to: number) =>
        to - from >= SKIPPED_SEC && siteStarts.filter((at) => at >= from && at < to).length >= LEAST_WORDS;
    const parts: SkippedPart[] = [];
    let at = 0;

    for (const line of heard) {
        // The line after the gap is heard again with it, because it often holds the last words of the gap.
        if (isSkipped(at, line.start)) {
            parts.push({ from: at, to: line.end });
        }

        at = Math.max(at, line.end);
    }

    return isSkipped(at, durationSec) ? [...parts, { from: at, to: durationSec }] : parts;
}

const wordCount = (lines: readonly SpokenLine[]) =>
    lines.flatMap(({ text }) => text.split(/\s+/u)).filter(Boolean).length;

/** The lines with the part in place of what stood there, when the part says more. */
export function withPart(lines: readonly SpokenLine[], { from, to }: SkippedPart, heard: readonly SpokenLine[]) {
    const isInside = ({ start }: SpokenLine) => start >= from && start < to;
    const moved = heard.map((line) => ({ ...line, start: line.start + from, end: Math.min(line.end + from, to) }));

    if (wordCount(moved) <= wordCount(lines.filter(isInside))) {
        return [...lines];
    }

    return [...lines.filter((line) => !isInside(line)), ...moved].sort((a, b) => a.start - b.start);
}

/** Hears each skipped part alone. `hear` writes down the words of a sound file. */
export async function hearSkipped({
    movie,
    parts,
    lines,
    soundPath,
    hear,
    cut = cutSound,
}: {
    movie: string;
    parts: readonly SkippedPart[];
    lines: readonly SpokenLine[];
    /** Where the sound of a part lies while the model hears it. */
    soundPath: string;
    hear: (sound: string, durationSec: number) => Promise<SpokenLine[]>;
    cut?: (movie: string, part: SkippedPart, to: string) => Promise<unknown>;
}): Promise<SpokenLine[]> {
    let whole = [...lines];

    try {
        for (const part of parts) {
            await cut(movie, part, soundPath);
            whole = withPart(whole, part, await hear(soundPath, part.to - part.from));
        }
    } finally {
        rmSync(soundPath, { force: true });
    }

    return whole;
}

const cutSound = (movie: string, { from, to }: SkippedPart, path: string) =>
    runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", String(from), "-t", String(to - from), "-i", movie],
            ...["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", path],
        ],
    });
