import { existsSync, readdirSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import type { z } from "zod";
import { readCandidates } from "./candidates";
import type { ClipCard } from "./clip-card";
import { showsClippers } from "./clipper";
import { hillsOf } from "./hills";
import { clipsDir } from "./paths";
import { channelsOf, profileNamed } from "./prepare/source";
import { NO_WORDS, readProfile, type StreamerProfile } from "./profiles";
import { listPosts, type PostRecord } from "./publishers/post-record";
import { type Recording, recordingRows } from "./recording";
import { type KnownVod, knownVod } from "./recording-words";
import { personOf } from "./same-person";
import type { StreamerPage, StreamerRow, streamerRecordingSchema } from "./service/areas/watch/protocol";
import { profilesDir } from "./settings";
import { streamTitle } from "./stream-title";
import { namesOf, readStreamerMemory, watchedStreamers } from "./streamer-memory";
import { streamerPicture } from "./streamer-picture";
import { watchSchema } from "./watch";

/** A stream counts as running for so long after the clock saw it. */
const LIVE_FOR_MS = 45 * 60_000;
export const isLiveNow = ({ live, seenAt }: Recording, now: number) => live && now - Date.parse(seenAt) < LIVE_FOR_MS;

const headers = () => recordingRows().flatMap((row) => (row.ok ? [row.value] : []));

/** Every recording that something is saved about, also from before each one had a header. */
export function knownVods(): KnownVod[] {
    const root = clipsDir("vods");
    return (existsSync(root) ? readdirSync(root) : []).flatMap((id) => {
        try {
            return knownVod(id) ?? [];
        } catch (error) {
            logger.warn({ error, id }, "[clips] a recording does not read");
            return [];
        }
    });
}

export async function profileOf(slug: string): Promise<StreamerProfile | null> {
    const dir = await profilesDir();

    try {
        return dir ? readProfile(dir, slug) : null;
    } catch (error) {
        logger.warn({ error, slug }, "[clips] a profile does not read");
        return null;
    }
}

/** The same mark for the same name on every Mac, until he chooses one. */
const MARKS = 6;
const markOf = (slug: string) => [...slug].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 997, 7) % MARKS;

/** Neither out nor over: it has a time, it is on its way, or it waits for the person. */
const isOpen = ({ state, cancelledAt, gaveUp }: PostRecord) =>
    state !== "published" && state !== "failed" && !cancelledAt && !gaveUp;

/** The side list: whom he watches first, then everybody with a clip or a recording. */
export async function streamerRows(cards: readonly ClipCard[], now = Date.now()): Promise<StreamerRow[]> {
    const watched = new Map(watchedStreamers().map(({ slug, watch }) => [slug, watch]));
    const recordings = headers();
    const posts = listPosts().filter(isOpen);
    const others = [...cards, ...recordings, ...knownVods()].flatMap(({ streamer }) => streamer ?? []);
    const slugs = [...new Set([...watched.keys(), ...others])];
    const rows = slugs.map(async (slug): Promise<StreamerRow> => {
        const profile = await profileOf(slug);
        const watch = watched.get(slug);
        const own = cards.filter((card) => card.streamer === slug);
        const ids = new Set(own.map(({ clipId }) => clipId));
        const { after, count } = watch ?? watchSchema.parse({});
        return {
            ...{ slug, name: profile?.name ?? slug, picture: streamerPicture(slug), after, count },
            mark: (readStreamerMemory(slug).mark ?? markOf(slug)) % MARKS,
            live: recordings.some((row) => row.streamer === slug && isLiveNow(row, now)),
            watched: watch !== undefined,
            waiting: own.filter(({ stage, ready }) => stage === "new" && ready).length,
            counts: { clips: own.length, posts: posts.filter(({ clipId }) => ids.has(clipId)).length },
            verdict: profile?.verdict ?? null,
            program: profile?.program ?? null,
            submit: profile?.rules?.submit ?? null,
        };
    });
    return (await Promise.all(rows)).sort(
        (a, b) => Number(b.watched) - Number(a.watched) || a.name.localeCompare(b.name)
    );
}

/** What stands under the name of a verdict when the profile has no sentence. */
const MAY: Record<string, string> = {
    allowed: "Clips are allowed.",
    "allowed-with-conditions": "Clips are allowed, with conditions.",
    "official-program": "There is an official programme for clips.",
    tolerated: "Clips are tolerated, but nobody said a clear yes.",
    "ask-first": "Ask first.",
    forbidden: "This streamer does not want clips.",
};
const NOBODY_KNOWS = "Nobody looked up yet whether clips are allowed.";

export async function streamerPage(name: string, cards: readonly ClipCard[]): Promise<StreamerPage> {
    const slug = personOf(name);
    const [row] = (await streamerRows(cards)).filter((item) => item.slug === slug);

    if (!row) {
        throw new Error(`Nobody knows a streamer ${slug}`);
    }

    const memory = readStreamerMemory(slug);
    const profile = await profileOf(slug);
    const named = await profileNamed(slug);
    const vods = knownVods().filter(({ streamer }) => streamer === slug);
    const finished = headers()
        .filter((item) => item.streamer === slug && !item.live && item.startedAt)
        .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
    const [last] = finished;
    const heads = cards
        .filter((card) => card.streamer === slug)
        .flatMap(({ cover }) => (cover && !cover.poster ? [cover] : []));
    const sites = named ? channelsOf(named).map(({ site }) => site) : memory.pages.map(({ site }) => site);
    return {
        row,
        sites: [...new Set(sites.length > 0 ? sites : vods.map(({ site }) => site))],
        last: last?.startedAt ? { at: last.startedAt, durationSec: last.durationSec ?? 0 } : null,
        recordings: new Set([...vods.map(({ id }) => id), ...finished.map(({ id }) => id)]).size,
        may: {
            ...(profile?.may ?? NO_WORDS),
            say: profile?.may?.say ?? (profile ? (MAY[profile.verdict] ?? NOBODY_KNOWS) : NOBODY_KNOWS),
            // The notes hold a day. At noon it is the same day in every zone.
            date: profile?.may?.date?.replace(/^(\d{4}-\d{2}-\d{2})$/u, "$1T12:00:00.000Z") ?? null,
        },
        face: [...heads].sort((a, b) => b.quality - a.quality)[0] ?? null,
        neverCutOut: memory.cutout === "never",
        names: namesOf(slug),
        namesClippers: showsClippers(slug),
    };
}

const DAY_MS = 24 * 3600_000;
const SOON_DAYS = 3;
const HILL = 60;

/** One sentence about a recording that he should know before he opens it. */
export function noteOf(header: Recording | undefined, now: number): string | null {
    if (!header) {
        return null;
    }

    if (header.goneAt) {
        return "The site took it away.";
    }

    if (header.access === "subscribers") {
        return "It is only for subscribers.";
    }

    if (isLiveNow(header, now)) {
        return "The stream runs now.";
    }

    const days = header.goesAt ? (Date.parse(header.goesAt.at) - now) / DAY_MS : Number.POSITIVE_INFINITY;
    return days > SOON_DAYS
        ? null
        : days < 1
          ? "The site takes it away soon."
          : `The site takes it away in about ${Math.round(days)} ${Math.round(days) === 1 ? "day" : "days"}.`;
}

/** The recordings of one streamer, the newest first. `workOf`: what the queue does with one now, or null. */
export function streamerRecordings(
    slug: string,
    cards: readonly ClipCard[],
    workOf: (recordingId: string) => string | null,
    now = Date.now()
): Array<z.infer<typeof streamerRecordingSchema>> {
    const byId = new Map(headers().map((row) => [row.id, row]));
    const vods = new Map(knownVods().map((vod) => [vod.id, vod]));
    const ids = new Set(
        [...byId.values(), ...vods.values()].flatMap(({ id, streamer }) => (streamer === slug ? [id] : []))
    );
    return [...ids]
        .map((id) => {
            const header = byId.get(id);
            const vod = vods.get(id);
            const moments = readCandidates(id)?.candidates ?? [];
            return {
                recordingId: id,
                title: streamTitle(header?.title ?? readCandidates(id)?.vod.title ?? id),
                startedAt: header?.startedAt ?? null,
                durationSec: vod?.durationSec ?? 0,
                chat: vod ? hillsOf(vod, HILL).chat : null,
                moments: moments.filter(({ state }) => state !== "dropped").length,
                clips: cards.filter(({ recordingId }) => recordingId === id).length,
                note: workOf(id) ?? noteOf(header, now),
            };
        })
        .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
}
