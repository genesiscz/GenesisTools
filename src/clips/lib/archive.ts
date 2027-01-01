import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { stemOf, tokensOf } from "./archive-words";
import { readJsonFile, writeJsonFile } from "./json-file";
import { clipsDir } from "./paths";

/** Made on each use, so that a changed GENESIS_TOOLS_HOME is followed. */
const storage = () => new Storage("clips");
const STREAMER = /^[a-z0-9][a-z0-9._-]*$/i;
const PAUSE_SEC = 1.5;
const MAX_WORDS = 30;

const segmentSchema = z.object({ start: z.number(), end: z.number(), text: z.string() });

/** One recording with its words. `dateOf` says what the date is: when a video was uploaded or a clip was made. */
const entrySchema = z.object({
    version: z.literal(1),
    id: z.string(),
    streamer: z.string(),
    url: z.string(),
    title: z.string().nullable(),
    date: z.string().nullable(),
    dateOf: z.enum(["upload", "clip"]).nullable(),
    language: z.string().nullable(),
    segments: z.array(segmentSchema),
});
export type ArchiveEntry = z.infer<typeof entrySchema>;

/** The shape of a transcript file that lies in the folder of transcripts that already exist. */
const transcriptSchema = z.object({
    url: z.string(),
    lang: z.string().nullish(),
    segments: z.array(segmentSchema),
    title: z.string().nullish(),
    slug: z.string().nullish(),
});

export function archiveDir(streamer: string): string {
    if (!STREAMER.test(streamer)) {
        throw new Error(`"${streamer}" is not a streamer name (letters, digits, dot, dash)`);
    }

    return clipsDir("archive", streamer.toLowerCase());
}

/** Read synchronously because an effect of the director is synchronous. */
export function transcriptsDir(): string | null {
    const path = storage().getConfigPath();

    if (!existsSync(path)) {
        return null;
    }

    const config = z
        .object({ transcriptsDir: z.string().nullish() })
        .safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    return config.success ? (config.data.transcriptsDir ?? null) : null;
}

export async function setTranscriptsDir(dir: string): Promise<void> {
    // Kept absolute: a later run can start in another folder.
    const folder = resolve(dir);

    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`${dir} is not a folder`);
    }

    await storage().setConfigValue("transcriptsDir", folder);
}

export function saveEntry(entry: ArchiveEntry): ArchiveEntry {
    const path = join(archiveDir(entry.streamer), `${entry.id}.json`);
    return writeJsonFile(path, entrySchema, entry);
}

export function hasEntry(streamer: string, id: string): boolean {
    return existsSync(join(archiveDir(streamer), `${id}.json`));
}

const jsonIn = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : []);

/** A Kick clip id is a ULID, whose first ten characters are the time it was made. */
export function dateOfKickClip(url: string): string | null {
    const id = /clip_([0-9A-HJKMNP-TV-Z]{10})[0-9A-HJKMNP-TV-Z]{16}/i.exec(url)?.[1];

    if (!id) {
        return null;
    }

    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const millis = [...id.toUpperCase()].reduce((total, char) => total * 32 + alphabet.indexOf(char), 0);
    return dayOf(new Date(millis));
}

export function dayOf(date: Date): string {
    const part = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

function researchEntries(streamer: string | null): ArchiveEntry[] {
    const dir = transcriptsDir();

    if (!dir) {
        return [];
    }

    return jsonIn(dir).flatMap((name) => {
        const parsed = transcriptSchema.safeParse(readLoose(join(dir, name)));

        if (!parsed.success || !parsed.data.slug) {
            logger.debug({ name }, "[clips] a transcript file has another shape or names no streamer");
            return [];
        }

        const { url, lang, segments, title, slug } = parsed.data;

        if (streamer && slug.toLowerCase() !== streamer.toLowerCase()) {
            return [];
        }

        const date = dateOfKickClip(url);
        return [
            {
                version: 1 as const,
                id: name.slice(0, -".json".length),
                streamer: slug.toLowerCase(),
                url,
                title: title ?? null,
                date,
                dateOf: date ? ("clip" as const) : null,
                language: lang ?? null,
                segments,
            },
        ];
    });
}

function readLoose(path: string): unknown {
    try {
        return SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
    } catch (error) {
        logger.warn({ error, path }, "[clips] a transcript file cannot be read");
        return null;
    }
}

function ownEntries(streamer: string | null): ArchiveEntry[] {
    const root = clipsDir("archive");

    if (!existsSync(root)) {
        return [];
    }

    const names = streamer
        ? [streamer.toLowerCase()]
        : readdirSync(root, { withFileTypes: true })
              .filter((item) => item.isDirectory() && STREAMER.test(item.name))
              .map((item) => item.name);

    return names.flatMap((name) =>
        jsonIn(archiveDir(name)).flatMap((file) => {
            try {
                const entry = readJsonFile(join(archiveDir(name), file), entrySchema);
                return entry ? [entry] : [];
            } catch (error) {
                logger.warn({ error, file }, "[clips] an archive file does not fit its schema");
                return [];
            }
        })
    );
}

/** Every recording of a streamer (all streamers for null). The archive's own copy of a URL wins: it has the date. */
export function loadEntries(streamer: string | null): ArchiveEntry[] {
    const own = ownEntries(streamer);
    const have = new Set(own.map((entry) => entry.url));
    return [...own, ...researchEntries(streamer).filter((entry) => !have.has(entry.url))];
}

export interface Said {
    text: string;
    /** Null where the transcript has no times. */
    sec: number | null;
    entry: ArchiveEntry;
    before: string | null;
    after: string | null;
}

/** The transcript as sentences: by punctuation, a pause, or a length, because captions often have no full stops. */
export function sentencesOf(entry: ArchiveEntry): Said[] {
    const found: Array<{ text: string; sec: number | null }> = [];
    let words: string[] = [];
    let startSec: number | null = null;
    let lastEnd: number | null = null;
    const close = () => {
        if (words.length > 0) {
            found.push({ text: words.join(" "), sec: startSec });
        }

        words = [];
    };

    for (const segment of entry.segments) {
        const timed = segment.end > 0;

        if (timed && lastEnd !== null && segment.start - lastEnd > PAUSE_SEC) {
            close();
        }

        lastEnd = timed ? segment.end : null;
        const parts: Array<{ word: string; ends: boolean }> = [];

        for (const token of segment.text.split(/\s+/)) {
            const ends = /[.!?…]["“”'»)]*$/u.test(token);

            if (/[\p{L}\p{N}]/u.test(token)) {
                parts.push({ word: token, ends });
                continue;
            }

            // A full stop that stands alone ends the sentence before it all the same.
            const before = parts.at(-1);

            if (ends && before) {
                before.ends = true;
            } else if (ends) {
                close();
            }
        }

        for (const [index, { word, ends }] of parts.entries()) {
            if (words.length === 0) {
                startSec = timed ? segment.start + ((segment.end - segment.start) * index) / parts.length : null;
            }

            words.push(word);

            if (words.length >= MAX_WORDS || ends) {
                close();
            }
        }
    }

    close();

    return found.map((item, index) => ({
        ...item,
        entry,
        before: found[index - 1]?.text ?? null,
        after: found[index + 1]?.text ?? null,
    }));
}

/** The URL that opens at the second. A clip has no place to jump to, so it opens as it is. */
export function linkAt(url: string, sec: number | null): string {
    if (sec === null || !URL.canParse(url) || /\/clips?\//.test(url)) {
        return url;
    }

    const link = new URL(url);
    const whole = Math.floor(sec);

    if (/twitch\.tv$/.test(link.hostname)) {
        const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
        link.searchParams.set("t", `${h}h${m}m${s}s`);
    } else {
        link.searchParams.set("t", /youtu/.test(link.hostname) ? `${whole}s` : String(whole));
    }

    return link.toString();
}

export interface Match extends Said {
    /** How often the words stand in this sentence. */
    times: number;
    link: string;
}

/** Every sentence that holds all words of the query, matched by stem, newest first. */
export function search(entries: readonly ArchiveEntry[], query: string): Match[] {
    const wanted = tokensOf(query).map(stemOf);

    if (wanted.length === 0) {
        throw new Error("Give at least one word to search for");
    }

    const matches = entries.flatMap((entry) => {
        // A cheap look first: a recording without the first stem holds no sentence worth building.
        const all = entry.segments.map((segment) => segment.text).join(" ");

        if (!tokensOf(all).some((token) => stemOf(token) === wanted[0])) {
            return [];
        }

        return sentencesOf(entry).flatMap((said) => {
            const stems = tokensOf(said.text).map(stemOf);
            const times = Math.min(...wanted.map((stem) => stems.filter((item) => item === stem).length));
            return times > 0 ? [{ ...said, times, link: linkAt(entry.url, said.sec) }] : [];
        });
    });

    return matches.sort(
        (a, b) => (b.entry.date ?? "").localeCompare(a.entry.date ?? "") || (a.sec ?? 0) - (b.sec ?? 0)
    );
}

export interface MonthCount {
    /** "2026-11", or null for recordings without a date. */
    month: string | null;
    times: number;
    recordings: number;
}

export function countByMonth(matches: readonly Match[]): MonthCount[] {
    const months = new Map<string | null, { times: number; urls: Set<string> }>();

    for (const match of matches) {
        const month = match.entry.date?.slice(0, 7) ?? null;
        const found = months.get(month) ?? { times: 0, urls: new Set<string>() };
        found.times += match.times;
        found.urls.add(match.entry.url);
        months.set(month, found);
    }

    return [...months]
        .map(([month, { times, urls }]) => ({ month, times, recordings: urls.size }))
        .sort((a, b) => (a.month ?? "9").localeCompare(b.month ?? "9"));
}
