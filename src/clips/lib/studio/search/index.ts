import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { LICENCES } from "../types";
import type { Archive, ArchiveHit, Licence } from "./archive";
import { nasa } from "./nasa";
import { openverse } from "./openverse";

const { log } = logger.scoped("clips-studio-search");

export const ARCHIVES: readonly Archive[] = [openverse, nasa];
const DEADLINE_MS = 20_000;

export const searchAnswerSchema = z.object({
    pictures: z.array(
        z.object({
            title: z.string(),
            author: z.string().nullable(),
            archive: z.string(),
            page: z.string(),
            from: z.string(),
            thumbnail: z.string(),
            licence: z.enum(LICENCES),
            licenceText: z.string(),
        })
    ),
    /** How many came under a licence that this series does not take. */
    leftOut: z.number().int(),
    /** One sentence for each archive that did not answer. */
    failed: z.array(z.string()),
});
export type SearchAnswer = z.infer<typeof searchAnswerSchema>;

export interface PictureSearch {
    words: string;
    /** The licences that the series takes. */
    licences: readonly string[];
    signal?: AbortSignal;
    fetch?: typeof fetch;
    archives?: readonly Archive[];
    deadlineMs?: number;
}

/** Asks every archive at once. One that does not answer is named, and the others still answer. */
export async function searchPictures({
    words,
    licences,
    signal,
    fetch: load = fetch,
    archives = ARCHIVES,
    deadlineMs = DEADLINE_MS,
}: PictureSearch): Promise<SearchAnswer> {
    const asked = words.trim();

    if (!asked) {
        throw new Error("Say what the picture should show.");
    }

    const answers = await Promise.allSettled(
        archives.map((archive) => {
            const deadline = AbortSignal.timeout(deadlineMs);
            return archive.search(asked, {
                signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
                fetch: load,
            });
        })
    );
    signal?.throwIfAborted();
    const hits: ArchiveHit[] = [];
    const failed: string[] = [];

    answers.forEach((answer, place) => {
        const { title = "An archive" } = archives[place] ?? {};

        if (answer.status === "fulfilled") {
            hits.push(...answer.value);
            return;
        }

        log.warn({ error: answer.reason, archive: title }, "an archive did not answer");
        const why: unknown = answer.reason;
        const isLate = why instanceof Error && ["TimeoutError", "AbortError"].includes(why.name);
        failed.push(isLate ? `${title} did not answer in time.` : plainFailure(title, why));
    });

    const takes = (hit: ArchiveHit): hit is ArchiveHit & { licence: Licence } =>
        hit.licence !== null && licences.includes(hit.licence);
    const pictures = hits.filter(takes);
    return { pictures, leftOut: hits.length - pictures.length, failed };
}

/** Our own sentences pass through. Anything else, such as a network error, becomes one. */
const plainFailure = (title: string, error: unknown) =>
    error instanceof Error && error.message.startsWith(title) ? error.message : `${title} could not be reached.`;
