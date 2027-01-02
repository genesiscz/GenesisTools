import { copyFileSync, existsSync, rmSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { execToolInteractive } from "@genesiscz/utils/cli/tools";
import { SafeJSON } from "@genesiscz/utils/json";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { brokenStretch, brokenWords } from "./caption-broken";
import type { Clip } from "./clip";
import { transcribeArgs } from "./clip-words";
import { cleanTranscript, isHeard } from "./heard-words";
import { readJsonFile } from "./json-file";
import { transcriptPathFor } from "./paths";
import { plainLength } from "./plain-length";
import { transcribeWork } from "./prepare/transcribe-work";

/**
 * Hearing a clip again with the model of this Mac, when the captions of the site lost letters. The better words are the
 * ones of the captions; the other ones stay beside the movie.
 */

const SITE_NAMES: Record<NonNullable<Clip["source"]>["site"], string> = {
    youtube: "YouTube",
    twitch: "Twitch",
    kick: "Kick",
    file: "the file",
};

export interface HeldBack {
    /** Why the captions never come by themselves, in words for a person. */
    reason: string;
    /** What to ask him before the clip is heard again, with how long it takes. */
    question: string;
    command: string;
}

export function hearQuestion(durationSec: number): string {
    return `Hear the clip again on this Mac? ${plainLength(durationSec)} of sound, about ${plainLength(transcribeWork(durationSec))} of work`;
}

/** Null when the words are good, or a model on this Mac heard them already. */
export function heldBack({
    movie,
    clip,
    words,
    durationSec,
}: {
    movie: string;
    clip: Pick<Clip, "id" | "source"> | undefined;
    words: readonly string[];
    durationSec: number;
}): HeldBack | null {
    const stretch = brokenStretch(words);

    if (!stretch || isHeard(movie)) {
        return null;
    }

    const site = clip?.source ? SITE_NAMES[clip.source.site] : "the site";
    const command = toolCommand(`clips hear ${clip?.id ?? "<clip>"}`);
    return {
        reason: `The captions of ${site} lost letters here: ${stretch.broken} of ${stretch.of} words. They do not come by themselves.`,
        question: hearQuestion(durationSec),
        command,
    };
}

/** What the window reads about the words of a clip. Null: the words are good, or there are none. */
export const wordsStateSchema = z.object({
    broken: z.number(),
    of: z.number(),
    say: z.string(),
    /** The clip can be heard again, which takes about so many seconds of work. Null: it was heard already. */
    hearAgain: z.object({ sec: z.number() }).nullable(),
});
export type WordsState = z.infer<typeof wordsStateSchema>;

export function wordsState({
    movie,
    source,
    durationSec,
}: Pick<Clip, "movie" | "source" | "durationSec">): WordsState | null {
    const path = transcriptPathFor(movie);

    if (!existsSync(path)) {
        return null;
    }

    const stretch = brokenStretch(wordsIn(path));

    if (!stretch) {
        return null;
    }

    const heard = isHeard(movie) || existsSync(heardPathOf(movie));
    const site = source ? SITE_NAMES[source.site] : "the site";
    return {
        ...stretch,
        say: heard
            ? `Some words here are broken: ${stretch.broken} of ${stretch.of} words.`
            : `The captions of ${site} lost letters here: ${stretch.broken} of ${stretch.of} words.`,
        hearAgain: heard ? null : { sec: transcribeWork(durationSec) },
    };
}

const textsSchema = z.object({
    segments: z.array(z.object({ text: z.string(), words: z.array(z.object({ word: z.string() })).optional() })),
});

function wordsIn(path: string): string[] {
    return (readJsonFile(path, textsSchema)?.segments ?? [])
        .flatMap((line) => line.words?.map(({ word }) => word) ?? line.text.split(/\s+/u))
        .filter(Boolean);
}

/** The model has to say about as much as the site did, or it lost whole sentences; then fewer broken words win. */
const LEAST_SAID = 0.6;

export function heardIsBetter(site: readonly string[], heard: readonly string[]): boolean {
    const share = (words: readonly string[]) => brokenWords(words).length / Math.max(1, words.length);
    return heard.length >= LEAST_SAID * site.length && share(heard) < share(site);
}

export const sitePathOf = (movie: string) => transcriptPathFor(movie).replace(/\.json$/u, ".site.json");
export const heardPathOf = (movie: string) => transcriptPathFor(movie).replace(/\.json$/u, ".heard.json");

export interface HeardAgain {
    /** Which words the captions have now. */
    taken: "heard" | "site";
    siteBroken: number;
    heardBroken: number;
    /** Where the words that were not taken are kept. */
    keptAt: string;
}

/**
 * Transcribes the movie into a file of its own. Only a person's yes starts it, which the caller asks for.
 * `run` is the transcription, which a test replaces.
 */
export async function hearAgain({
    movie,
    durationSec,
    language,
    load,
    run = (args) => heavyTurn("Clips hears a clip again", () => execToolInteractive(args)),
}: {
    movie: string;
    durationSec: number;
    language: string | null;
    load?: Parameters<typeof transcribeArgs>[2];
    run?: (args: string[]) => Promise<{ success: boolean }>;
}): Promise<HeardAgain> {
    const own = transcriptPathFor(movie);
    const heard = heardPathOf(movie);
    const args = transcribeArgs(movie, language, load).map((arg) => (arg === own ? heard : arg));
    const result = await run(args);

    if (!result.success || !existsSync(heard)) {
        throw new Error("The transcription failed; the captions are as they were");
    }

    cleanTranscript(movie, durationSec, heard);
    return takeBetter(movie);
}

/** Puts the better of the two into the transcript of the movie, and keeps the other one beside it. */
export function takeBetter(movie: string): HeardAgain {
    const own = transcriptPathFor(movie);
    const heard = heardPathOf(movie);
    const site = existsSync(sitePathOf(movie)) ? sitePathOf(movie) : own;
    const [siteWords, heardWords] = [wordsIn(site), wordsIn(heard)];
    const counts = { siteBroken: brokenWords(siteWords).length, heardBroken: brokenWords(heardWords).length };

    if (!heardIsBetter(siteWords, heardWords)) {
        return { taken: "site", ...counts, keptAt: heard };
    }

    if (!existsSync(sitePathOf(movie))) {
        copyFileSync(own, sitePathOf(movie));
    }

    const text = readJsonFile(heard, z.object({}).passthrough());
    atomicWriteFileSync(own, `${SafeJSON.stringify({ ...text, heard: true }, null, 2)}\n`);
    rmSync(heard, { force: true });
    return { taken: "heard", ...counts, keptAt: sitePathOf(movie) };
}
