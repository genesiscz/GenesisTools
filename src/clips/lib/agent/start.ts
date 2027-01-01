import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openProject } from "@app/recorder/lib/edit";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { formatTimecode } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { addClip } from "../add";
import { loadEntries, search } from "../archive";
import { type Clip, changeClip, listClips } from "../clip";
import { actorHere } from "../clip-decision";
import { exportsOf } from "../clip-exports";
import { nameOf } from "../clip-name";
import { cutCandidate, locateCandidate } from "../cut";
import { acceptDefaults } from "../prepare/clip-steps";
import { LIVE_PREPARE } from "../prepare/live";
import { draftRows } from "../prepare/rows";
import { loadSettings } from "../prepare/settings";
import { readProposals } from "../proposals";
import { addRangeCandidate, ensureRecording } from "../range-candidate";
import { scanMovie } from "../scan";
import { hasWords } from "../service/overview";
import { providerOfUrl, youtubeVideoId } from "../sites";
import { trimClip } from "../trim";
import { proofOf } from "./proof";

export const round = (value: number) => Math.round(value * 100) / 100;
const MINUTE = 60_000;
export const FIND_MS = 25 * MINUTE;
const START_MS = 15 * MINUTE;

export const within = (ms: number, signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

export interface ClipRow {
    /** The number that open(streamer, n) takes. */
    n: number;
    id: string;
    title: string;
    streamer: string | null;
    seconds: number;
    state: "draft" | "picked" | "dropped" | "exported" | "clip";
    words: boolean;
    why?: string;
}

/** The clips on this Mac: the prepared ones first, the best of each recording first, then the others, newest first. */
export function clipRows({ streamer }: { streamer?: string } = {}): ClipRow[] {
    const drafts = draftRows();
    const known = new Set(drafts.map((row) => row.clipId));
    const rows = [
        ...drafts.map((row) => ({
            id: row.clipId,
            title: row.title,
            streamer: row.streamer,
            seconds: round(row.durationSec),
            state: row.state,
            words: row.words,
            ...(row.reasons.length > 0 ? { why: row.reasons.join("; ") } : {}),
        })),
        ...listClips()
            .filter((clip) => !known.has(clip.id))
            .map((clip) => ({
                id: clip.id,
                title: nameOf(clip),
                streamer: clip.streamer,
                seconds: round(clip.durationSec),
                state: exportsOf(clip.id).length > 0 ? ("exported" as const) : ("clip" as const),
                words: hasWords(clip.movie),
            })),
    ];
    return rows
        .filter((row) => !streamer || row.streamer?.toLowerCase() === streamer.toLowerCase())
        .map((row, index) => ({ n: index + 1, ...row }));
}

/** The id of a clip by its id, a part of it, its movie, words of its title, or a streamer and a number. */
export function clipIdOf(name: string | number, n?: number): string {
    const rows = clipRows();

    if (rows.length === 0) {
        throw new Error('There is no clip yet. Make one: clips.start("<address of a clip, or a file>")');
    }

    const list = (some: readonly ClipRow[]) =>
        some
            .slice(0, 12)
            // The number is the one that picks it from this very list.
            .map(
                (row, index) =>
                    `${index + 1}. ${row.title} (${row.streamer ?? "no streamer"}, ${row.seconds} s): ${row.id}`
            )
            .join("\n");

    if (typeof name === "number") {
        const row = rows[name - 1];

        if (!row) {
            throw new Error(`There are ${rows.length} clips:\n${list(rows)}`);
        }

        return row.id;
    }

    const wanted = name.trim().toLowerCase();

    // Every title holds the empty text, so a blank name would pick a clip that nobody named.
    if (!wanted) {
        throw new Error(`Name the clip. There are:\n${list(rows)}`);
    }

    const own = clipRows({ streamer: wanted });

    if (own.length > 0) {
        const row = own[(n ?? 1) - 1];

        if (!row) {
            throw new Error(`${name} has ${own.length} clips:\n${list(own)}`);
        }

        return row.id;
    }

    const exact = rows.find((row) => row.id === wanted);
    const byMovie = existsSync(name) ? listClips().find((clip) => clip.movie === resolve(name)) : undefined;

    if (exact || byMovie) {
        return exact?.id ?? byMovie?.id ?? wanted;
    }

    const near = rows.filter((row) => row.id.includes(wanted) || row.title.toLowerCase().includes(wanted));

    if (near.length === 1 || (near.length > 1 && n)) {
        const row = near[(n ?? 1) - 1];

        if (row) {
            return row.id;
        }
    }

    throw new Error(
        near.length > 1
            ? `"${name}" is ${near.length} clips; add a number:\n${list(near)}`
            : `No clip "${name}". There are:\n${list(rows)}`
    );
}

export interface SaidRow {
    /** The sentence, with the one before and the one after it. */
    said: string;
    title: string;
    streamer: string | null;
    date: string | null;
    /** Null where the transcript has no times. */
    at: string | null;
    link: string;
}

/** Where a streamer said something, in the transcripts of the archive. */
export function saidRows(text: string, { streamer, limit = 10 }: { streamer?: string; limit?: number } = {}) {
    const matches = search(loadEntries(streamer ?? null), text);
    return {
        found: matches.length,
        rows: matches.slice(0, limit).map(
            ({ text: said, before, after, sec, link, entry }): SaidRow => ({
                said: [before, said, after].filter(Boolean).join(" / "),
                title: entry.title ?? entry.id,
                streamer: entry.streamer,
                date: entry.date,
                at: sec === null ? null : formatTimecode(sec),
                link,
            })
        ),
    };
}

export interface StartOptions {
    from?: number;
    to?: number;
    streamer?: string;
    title?: string;
    language?: string;
    /** Keep exactly these seconds; else the ends move to a sentence or a pause. */
    exact?: boolean;
    /** "480p" for a try, absent for the best. */
    quality?: string;
    /** False leaves the clip without a scan and without effects. */
    effects?: boolean;
    signal?: AbortSignal;
}

const isRecording = (source: string) => {
    const site = providerOfUrl(source);
    return (
        Boolean(youtubeVideoId(source)) || (site !== null && CLIP_PROVIDERS[site].parseTarget(source).kind === "vod")
    );
};

/** A usual clip: the moment stands a few seconds after its start. */
const USUAL = { before: 5, length: 30 };
/** From here on a person wonders why the clip is longer than the part that was asked for. */
const WIDER_SEC = 4;

/** The second in a link, as a site and said() write it: "&t=4274s" or "?t=1h11m14s". */
export function secondIn(url: string): number | null {
    const time = /[?&#]t=(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?(?=&|$)/u.exec(url);
    const [hours, minutes, seconds] = (time ?? []).slice(1).map((part) => Number(part ?? 0));
    return time && /\d/u.test(time[0]) ? hours * 3600 + minutes * 60 + seconds : null;
}

/** The part of a recording that is meant: as it is given, else around the second of the link. */
function rangeIn(source: string, { from, to }: StartOptions): { from: number; to: number } | null {
    const second = secondIn(source);
    const start = from ?? (second === null ? null : Math.max(0, second - USUAL.before));
    return start === null ? null : { from: start, to: to ?? start + USUAL.length };
}

async function cutOf(source: string, options: StartOptions & { signal: AbortSignal }): Promise<Clip> {
    const { from, to, streamer, title, language, exact, quality, signal } = options;
    const how = { exact, quality, transcribe: false, interactive: false, by: actorHere(), signal };

    if (existsSync(source) || !isRecording(source)) {
        if (!existsSync(source) && !URL.canParse(source)) {
            locateCandidate(source);
            return (await cutCandidate({ id: source, ...how })).clip;
        }

        const { clip } = await addClip({ input: source, streamer, title, language, transcribe: false, signal });

        if (from !== undefined || to !== undefined) {
            await trimClip(clip.id, { fromSec: from ?? 0, toSec: Math.min(to ?? clip.durationSec, clip.durationSec) });
        }

        return clip;
    }

    const range = rangeIn(source, options);

    if (!range) {
        throw new Error(
            `That is a whole recording. Give the part: clips.start(url, { from: 3600, to: 3640 }), or let the tool look for the moments: clips.moments("${source}")`
        );
    }

    const vod = await ensureRecording(source, signal);
    const { id } = addRangeCandidate(vod, range.from, range.to);
    return (await cutCandidate({ id, ...how })).clip;
}

export interface Started {
    id: string;
    notes: string[];
}

/** Makes a clip from anything: a file, the address of a clip, a part of a recording, or a found moment. */
export async function startClip(source: string, options: StartOptions = {}): Promise<Started> {
    const signal = within(START_MS, options.signal);
    const clip = named(await cutOf(source, { ...options, signal }), options);
    const asked = isRecording(source) ? rangeIn(source, options) : null;
    const gotSec = clip.source.toSec - clip.source.fromSec;
    const isWider = asked !== null && gotSec - (asked.to - asked.from) > WIDER_SEC;
    const widened = `It has ${Math.round(gotSec)} s, because its ends moved to a sentence or a pause: trim() sets them, { exact: true } keeps yours`;
    const notes = hasWords(clip.movie)
        ? []
        : [
              "No words: the source has no captions. A transcription on this Mac needs the owner's yes; ask him, do not start one",
          ];

    if (isWider) {
        notes.unshift(widened);
    }

    if (!clip.streamer) {
        notes.push(
            'Nobody said whose clip it is, so its post has no credit line. Start it again with { streamer: "name" }'
        );
    }

    if (options.effects === false) {
        return { id: clip.id, notes };
    }

    // A second start of one source must not put back what somebody has taken out since the first.
    if (readProposals(clip.movie)?.proposals.some((item) => item.state === "accepted")) {
        return { id: clip.id, notes: [...notes, "This clip was here already, and it is as it was left"] };
    }

    await scanClip(clip.movie, { signal });
    const warnings = await acceptDefaults(LIVE_PREPARE, clip.movie);
    await drawFirstLook(clip, signal);
    return { id: clip.id, notes: [...notes, ...warnings] };
}

/** A later start can say whose clip it is, which the first one did not know. */
function named(clip: Clip, { streamer }: StartOptions): Clip {
    return streamer && clip.streamer !== streamer ? changeClip(clip.id, () => ({ streamer })) : clip;
}

/** Somebody who waits for a picture stops looking, so the first one is ready when the clip is. */
async function drawFirstLook(clip: Clip, signal: AbortSignal): Promise<void> {
    try {
        await proofOf({ clip, project: (await openProject(clip.movie)).project, signal });
    } catch (error) {
        signal.throwIfAborted();
        logger.warn({ error, clip: clip.id }, "[clips] the first look of a new clip was not drawn");
    }
}

export interface ScanOptions {
    /** Also cuts the person out of the picture, which three effects need and which takes longer than all the rest. */
    person?: boolean;
    signal?: AbortSignal;
}

export async function scanClip(movie: string, { person = false, signal }: ScanOptions = {}): Promise<void> {
    const { maxLoad } = await loadSettings();
    await scanMovie({ movie, matte: person, maxLoad, signal: within(START_MS, signal) });
}
