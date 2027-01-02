import { copyFileSync, existsSync, rmSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { execToolInteractive } from "@genesiscz/utils/cli/tools";
import { SafeJSON } from "@genesiscz/utils/json";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { brokenStretch, brokenWords } from "./caption-broken";
import { mendedWords } from "./caption-mend";
import type { Clip } from "./clip";
import { transcribeArgs } from "./clip-words";
import { hearSkipped, skippedParts } from "./hear-skipped";
import { cleanTranscript, isHeard, type SpokenLine } from "./heard-words";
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

    if (!stretch || isHeard(movie) || existsSync(sitePathOf(movie))) {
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

    const heard = isHeard(movie) || [heardPathOf(movie), sitePathOf(movie)].some((file) => existsSync(file));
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
    segments: z.array(
        z.object({
            text: z.string(),
            start: z.number(),
            words: z.array(z.object({ word: z.string(), start: z.number() })).optional(),
        })
    ),
});
const linesSchema = z.object({
    segments: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })),
});

const linesIn = (path: string): SpokenLine[] => readJsonFile(path, linesSchema)?.segments ?? [];

/** When each word starts. A line without times for its words counts from its own start. */
const wordStartsIn = (path: string): number[] =>
    (readJsonFile(path, textsSchema)?.segments ?? []).flatMap(
        ({ text, start, words }) =>
            words?.map((word) => word.start) ??
            text
                .split(/\s+/u)
                .filter(Boolean)
                .map(() => start)
    );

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
    /** Which words the captions have now. Mended: the ones of the site, and the broken ones as the model heard them. */
    taken: "mended" | "heard" | "site";
    siteBroken: number;
    heardBroken: number;
    /** How many words of the site were repaired or taken out. */
    mended: number;
    /** Where the words that were not taken are kept. */
    keptAt: string;
}

/**
 * Transcribes the movie into a file of its own, and a part that the model skipped once more alone. Only a person's yes
 * starts it, which the caller asks for.
 * `run` is the transcription, which a test replaces.
 */
export async function hearAgain({
    movie,
    durationSec,
    language,
    load,
    run = (args) => heavyTurn("Clips hears a clip again", () => execToolInteractive(args)),
    cut,
}: {
    movie: string;
    durationSec: number;
    language: string | null;
    load?: Parameters<typeof transcribeArgs>[2];
    run?: (args: string[]) => Promise<{ success: boolean }>;
    cut?: Parameters<typeof hearSkipped>[0]["cut"];
}): Promise<HeardAgain> {
    const own = transcriptPathFor(movie);
    const heard = heardPathOf(movie);
    const transcribe = async (sound: string, soundSec: number, to: string) => {
        const args = transcribeArgs(movie, language, load).map((arg) =>
            arg === own ? to : arg === movie ? sound : arg
        );
        const result = await run(args);

        if (!result.success || !existsSync(to)) {
            throw new Error("The transcription failed; the captions are as they were");
        }

        cleanTranscript(movie, soundSec, to);
        return linesIn(to);
    };
    const lines = await transcribe(movie, durationSec, heard);
    const site = existsSync(sitePathOf(movie)) ? sitePathOf(movie) : own;
    const parts = skippedParts({ siteStarts: wordStartsIn(site), heard: lines, durationSec });

    if (parts.length > 0) {
        const partPath = heard.replace(/\.json$/u, ".part.json");
        const whole = await hearSkipped({
            movie,
            parts,
            lines,
            soundPath: heard.replace(/\.json$/u, ".part.wav"),
            hear: (sound, soundSec) => transcribe(sound, soundSec, partPath),
            cut,
        });
        rmSync(partPath, { force: true });
        atomicWriteFileSync(
            heard,
            `${SafeJSON.stringify({ heard: true, text: whole.map(({ text }) => text).join(" "), segments: whole }, null, 2)}\n`
        );
    }

    return takeBetter(movie);
}

const siteFileSchema = z
    .object({
        segments: z.array(
            z
                .object({
                    text: z.string(),
                    words: z.array(z.object({ word: z.string(), end: z.number() }).passthrough()).optional(),
                })
                .passthrough()
        ),
    })
    .passthrough();

/** The transcript of the site with its words repaired. The time of a word that is taken out goes to the one before it. */
function writeMended(site: string, own: string, mended: readonly (string | null)[]): void {
    const file = readJsonFile(site, siteFileSchema);

    if (!file) {
        return;
    }

    let at = 0;
    const segments = file.segments.map(({ text, words, ...line }) => {
        if (!words) {
            const said = text
                .split(/\s+/u)
                .filter(Boolean)
                .flatMap(() => mended[at++] ?? []);
            return { ...line, text: said.join(" ") };
        }

        const kept: typeof words = [];

        for (const word of words) {
            const now = mended[at++];
            const last = kept.at(-1);

            if (now) {
                kept.push({ ...word, word: now });
            } else if (last) {
                last.end = word.end;
            }
        }

        return { ...line, text: kept.map(({ word }) => word).join(" "), words: kept };
    });
    const said = segments.filter(({ text }) => text !== "");
    const whole = { ...file, text: said.map(({ text }) => text).join(" "), segments: said };
    atomicWriteFileSync(own, `${SafeJSON.stringify(whole, null, 2)}\n`);
}

/** Puts the better of the two into the transcript of the movie, and keeps the other one beside it. */
export function takeBetter(movie: string): HeardAgain {
    const own = transcriptPathFor(movie);
    const heard = heardPathOf(movie);
    const site = existsSync(sitePathOf(movie)) ? sitePathOf(movie) : own;
    const [siteWords, heardWords] = [wordsIn(site), wordsIn(heard)];
    const counts = {
        siteBroken: brokenWords(siteWords).length,
        heardBroken: brokenWords(heardWords).length,
        mended: 0,
    };
    const keepSite = () => {
        if (!existsSync(sitePathOf(movie))) {
            copyFileSync(own, sitePathOf(movie));
        }
    };
    const mended = mendedWords(siteWords, heardWords);
    const repaired = mended ? siteWords.filter((word, index) => mended[index] !== word).length : 0;

    if (mended && repaired > 0) {
        keepSite();
        writeMended(site, own, mended);
        return { taken: "mended", ...counts, mended: repaired, keptAt: sitePathOf(movie) };
    }

    if (!heardIsBetter(siteWords, heardWords)) {
        return { taken: "site", ...counts, keptAt: heard };
    }

    keepSite();
    const text = readJsonFile(heard, z.object({}).passthrough());
    atomicWriteFileSync(own, `${SafeJSON.stringify({ ...text, heard: true }, null, 2)}\n`);
    rmSync(heard, { force: true });
    return { taken: "heard", ...counts, keptAt: sitePathOf(movie) };
}
