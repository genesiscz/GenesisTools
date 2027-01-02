import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readPaused } from "../auto";
import type { Publication } from "../channels";
import { changeJsonFile, readCacheFile } from "../json-file";
import { clipsDir } from "../paths";
import { readViews } from "../publishing";
import { addViews, listPublications } from "./publications";

const { log } = logger.scoped("clips-views");

/** A count older than this is read again. */
const DUE_MS = 20 * 60 * 60_000;
/** One link that does not answer must not hold the others. */
const LINK_MS = 60_000;

/** When each link was asked, also when the site gave no number: such a link is not asked every quarter of an hour. */
const askedSchema = z.object({ version: z.literal(1), asked: z.record(z.string(), z.string()) });
const askedPath = () => clipsDir("views-asked.json");
const keyOf = ({ clipId, platform }: Publication) => `${clipId}/${platform}`;

export type ReadViews = (url: string, signal?: AbortSignal) => Promise<number | null>;

export interface ViewCounting {
    read?: ReadViews;
    now?: () => number;
    signal?: AbortSignal;
    linkMs?: number;
    /** After each number that was written. */
    counted?: (publication: Publication) => void;
}

const isWeb = (url: string | null): url is string => url !== null && /^https?:\/\//i.test(url);

/** The views of one public link, written down when the site gives a number. It throws when the link does not answer. */
export async function countViews(
    item: Publication,
    { read = readViews, now = Date.now, signal, linkMs = LINK_MS }: ViewCounting = {}
): Promise<Publication | null> {
    if (!isWeb(item.url)) {
        return null;
    }

    const deadline = AbortSignal.timeout(linkMs);
    const ended = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const at = new Date(now()).toISOString();
    changeJsonFile(askedPath(), askedSchema, (file) => ({
        version: 1 as const,
        asked: { ...file?.asked, [keyOf(item)]: at },
    }));
    const count = await read(item.url, ended);
    // The person may give the post another link while the site is asked, and this number is not about that one.
    const current = listPublications().find((row) => row.clipId === item.clipId && row.platform === item.platform);
    return count === null || current?.url !== item.url ? null : addViews(item, count, new Date(now()).toISOString());
}

/** The public links whose newest count and newest try are both older than the limit. */
export function dueForViews(now: number): Publication[] {
    const asked = readCacheFile(askedPath(), askedSchema, 1)?.asked ?? {};
    const isOld = (at: string | undefined) => at === undefined || now - Date.parse(at) >= DUE_MS;
    return listPublications().filter(
        (item) => isWeb(item.url) && isOld(item.views.at(-1)?.at) && isOld(asked[keyOf(item)])
    );
}

/**
 * Reads the views of every public link that is due, one after the other. A link that fails is logged and the next one
 * goes on. Nothing is asked while "Stop all" holds the work.
 */
export async function countDueViews(counting: ViewCounting = {}): Promise<{ asked: number; counted: number }> {
    const { now = Date.now, signal, counted } = counting;
    let asked = 0;
    let found = 0;

    for (const item of dueForViews(now())) {
        if (signal?.aborted || (await readPaused())) {
            break;
        }

        asked++;

        try {
            const written = await countViews(item, counting);

            if (written) {
                found++;
                counted?.(written);
            }
        } catch (error) {
            log.warn({ error, clipId: item.clipId, platform: item.platform }, "the views of a post did not read");
        }
    }

    if (asked > 0) {
        log.info({ asked, counted: found }, "views were counted");
    }

    return { asked, counted: found };
}
