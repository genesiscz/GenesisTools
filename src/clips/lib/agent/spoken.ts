import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { readSavedFacts } from "../facts";
import { saidLines } from "../said";

export interface Spoken {
    fromSec: number;
    toSec: number;
    text: string;
}

export interface SpokenLine extends Spoken {
    n: number;
    words: Spoken[];
    /** A person or an agent corrected it, or the word is from the streamer's list. */
    fixed: boolean | "from his list";
}

/** What is said in the clip as it is now (said.ts), numbered from 1; null when nobody wrote the words down yet. */
export function spokenLines(movie: string, project: EditProject): SpokenLine[] | null {
    const fixes = project.transcript?.fixes ?? {};
    const lines = saidLines(movie, { fixes, facts: readSavedFacts(movie) });
    return lines?.map((line, index) => ({ n: index + 1, ...line })) ?? null;
}

/** The words that start in a stretch, as one text. */
export function saidBetween(lines: readonly SpokenLine[] | null, fromSec: number, toSec: number): string {
    return (lines ?? [])
        .flatMap((line) => line.words)
        .filter((word) => word.fromSec >= fromSec && word.fromSec < toSec)
        .map((word) => word.text)
        .join(" ");
}
