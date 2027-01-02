import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { loadEntries } from "./archive";
import { type Clip, listClips } from "./clip";
import { readSavedFacts } from "./facts";
import { readJsonFile } from "./json-file";
import { transcriptPathFor } from "./paths";
import { toldLanguage } from "./studio/page-words";

const transcriptSchema = z.object({
    language: z.string().nullish(),
    segments: z.array(z.object({ text: z.string() })).default([]),
});

const code = (language: string | null | undefined): string | null =>
    language ? language.slice(0, 2).toLowerCase() : null;

function transcriptOf(movie: string) {
    try {
        return readJsonFile(transcriptPathFor(movie), transcriptSchema);
    } catch (error) {
        logger.warn({ error, movie }, "[clips] the transcript cannot be read, so it names no language");
        return undefined;
    }
}

/**
 * What a clip's words are spoken in, for the effects that write words. Only from what is known already, the surest
 * first: the clip, its transcript, the words of its facts, the text of its captions, the streamer's other clips and the
 * recording it was cut from. Nothing is transcribed for it.
 */
export function spokenLanguage(movie: string, clip: Clip): string | null {
    if (clip.language) {
        return clip.language;
    }

    const transcript = transcriptOf(movie);
    const words = readSavedFacts(movie)?.facts.flatMap((fact) => (fact.kind === "word" ? [fact.text] : [])) ?? [];
    const found =
        code(transcript?.language) ??
        toldLanguage(words.join(" ")) ??
        toldLanguage(transcript?.segments.map((segment) => segment.text).join(" ") ?? "");

    if (found) {
        return found;
    }

    const other = clip.streamer
        ? listClips().find((known) => known.streamer === clip.streamer && known.language)
        : undefined;
    return other?.language ?? code(loadEntries(clip.streamer).find((entry) => entry.url === clip.source.url)?.language);
}
