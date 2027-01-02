import { mkdirSync } from "node:fs";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { readYoutubeHeatmap } from "@app/video/lib/youtube/list";
import { out } from "@genesiscz/utils/logger";
import {
    type Candidate,
    type CandidatesFile,
    changeCandidates,
    hasOldPlaces,
    movedToClipStart,
    PLACES_VERSION,
} from "./candidates";
import { momentsOfCaptions } from "./caption-moments";
import { CHAT_HISTORY_SEC, chatPathOf, ratedWith, recordRunningStream } from "./chat-load";
import { type ChatEvent, readChatEvents } from "./chat-signal";
import { dangerOfLines } from "./danger";
import { findMoments, type Moment } from "./find-score";
import { chatLaughs, endAfterSentence, funnyLines, type Laughed, sentencesOf, withFunnyLine } from "./funny-lines";
import { momentsOfHeatmap } from "./heatmap";
import { type Loudness, readVodLoudness, savedLevels } from "./loudness";
import { readSignals } from "./measure/results";
import { UNRATED } from "./moment-level";
import { asChosen, matcherFor, momentOrder, tasteStamp } from "./moment-taste";
import { openRecording } from "./open-recording";
import { clipsDir } from "./paths";
import { joinReplayed, joinWords } from "./reader/join";
import { type MomentsBy, momentsOfTrack, wordsNote } from "./reader/moments";
import { type NoTrack, type ReadVod, type RecordingTrack, trackOf } from "./reader/recording-track";
import type { TrackLine } from "./reader/track";
import { namedUpload } from "./reader/uploads";
import { noteRecording } from "./recording";
import { joinSignals, momentsOfSignals, stillAt } from "./signal-moments";
import { type VodSource, vodKey, vodSourceOf } from "./sites";
import { slugOf } from "./slug";
import { readViewerClips } from "./viewer-clips";
import { joinMoments, viewerMoments } from "./viewer-moments";
import { readYoutubeInfo, savedCaptions } from "./youtube";
import { savedYoutubeLoudness } from "./youtube-sound";

export { vodKey };

export interface FindOptions {
    url: string;
    fromSec?: number;
    toSec?: number;
    limit: number;
    sound: boolean;
    /** Which senses choose; absent takes all of them. */
    by?: MomentsBy;
    /** The same evening on YouTube, when a person knows it. */
    upload?: string;
    signal?: AbortSignal;
}

export { slugOf };

/** How much of the shorter one of two moments lies in the other one, 0..1. */
function sharedPart(a: Candidate, b: Candidate): number {
    const overlap = Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec);
    return Math.max(0, overlap) / Math.max(1, Math.min(a.toSec - a.fromSec, b.toSec - b.fromSec));
}

/** Two looks at one moment never start at the same second, so half of it in common is the same moment. */
const SAME_MOMENT = 0.5;

/**
 * Keeps what the person already knows and decided: a new moment over an old one takes its id and its number, and a kept
 * or skipped one stays as the person left it, also when a later look does not find it any more.
 */
export function mergeCandidates(found: readonly Candidate[], before: readonly Candidate[]): Candidate[] {
    const used = new Set<string>();
    const merged = found.flatMap((candidate) => {
        const same = before.filter((other) => sharedPart(candidate, other) > SAME_MOMENT);
        const [old] = same
            .filter((other) => !used.has(other.id))
            .sort((a, b) => sharedPart(candidate, b) - sharedPart(candidate, a));

        if (!old) {
            // A second find inside a moment that was decided would ask the person the same thing again.
            return same.some((other) => other.state !== "new") ? [] : [candidate];
        }

        used.add(old.id);
        return old.state === "new"
            ? [{ ...candidate, id: old.id, number: old.number }]
            : [{ ...candidate, ...old, score: candidate.score, why: old.why.length > 0 ? old.why : candidate.why }];
    });
    // `found` is in the order that this person chose (moment-taste.ts); what was decided before takes its place in it.
    const order = momentOrder();

    for (const old of before.filter(({ state, id }) => state !== "new" && !used.has(id))) {
        const at = merged.findIndex((candidate) => order(old, candidate) < 0);
        merged.splice(at < 0 ? merged.length : at, 0, old);
    }

    return merged;
}

/** What the words add to the moments: the line that made somebody laugh, and an end that cuts no sentence. */
function withWords(
    moments: readonly Moment[],
    {
        vodId,
        lines,
        events,
        durationSec,
    }: { vodId: string; lines: readonly TrackLine[] | null; events: readonly ChatEvent[] | null; durationSec: number }
): Moment[] {
    if (!lines) {
        return [...moments];
    }

    const heard = [
        ...lines.flatMap(({ marks }) => marks.filter(({ kind }) => kind === "laugh").map(({ atSec }) => atSec)),
        ...(readSignals(vodId)
            ?.signals.find(({ id }) => id === "laugh")
            ?.spans.map(({ fromSec }) => fromSec) ?? []),
    ].map((atSec): Laughed => ({ atSec, by: "voice" }));
    const funny = funnyLines({ lines, laughs: [...heard, ...chatLaughs(events ?? [])], messages: events ?? [] });
    const sentences = sentencesOf(lines);
    return moments.map((moment) => {
        const ended = endAfterSentence(withFunnyLine(moment, funny), sentences);
        // The seconds after a laugh can reach past the end of the recording.
        return { ...ended, toSec: Math.min(ended.toSec, Math.floor(durationSec)) };
    });
}

function toCandidates(
    moments: readonly Moment[],
    {
        key,
        url,
        lines,
        streamer,
    }: { key: string; url: string; lines: readonly TrackLine[] | null; streamer: string | null }
): Candidate[] {
    return moments.map((moment) => ({
        ...moment,
        id: `${key}-${moment.fromSec}`,
        vodUrl: url,
        state: "new",
        level: UNRATED,
        danger: lines ? dangerOfLines(lines, moment, streamer) : null,
    }));
}

type Found = Pick<CandidatesFile, "vod" | "words">;

/** `rated` was read before the moments were: a chat that came in meanwhile did not rate them. */
function store(
    file: Found,
    found: Candidate[],
    {
        rated,
        by = "both",
        lines,
    }: { rated: ReturnType<typeof ratedWith>; by?: MomentsBy; lines: readonly TrackLine[] | null }
): CandidatesFile {
    let shown: ReadonlySet<string> | null = null;
    const stored = changeCandidates(file.vod.id, (saved) => {
        const isLate = saved && hasOldPlaces({ site: saved.vod.site, placesVersion: saved.placesVersion });
        const before = (isLate ? saved.candidates.map(movedToClipStart) : saved?.candidates) ?? [];
        // A decided moment keeps its own seconds, so its warning is read from those and not from the found ones.
        const merged = mergeCandidates(found, before).map((candidate) =>
            lines ? { ...candidate, danger: dangerOfLines(lines, candidate, file.vod.streamer) } : candidate
        );
        const ids = new Set(merged.map(({ id }) => id));
        // One sense alone is a question of a person. It takes nothing out of the list that all of them made.
        const others = by === "both" ? [] : before.filter(({ id }) => !ids.has(id));
        shown = others.length > 0 ? ids : null;
        return {
            version: 1,
            vod: file.vod,
            words: file.words ?? saved?.words,
            foundAt: new Date().toISOString(),
            ...rated,
            placesVersion: PLACES_VERSION,
            candidates: [...merged, ...others],
        };
    });
    return shown ? { ...stored, candidates: stored.candidates.filter(({ id }) => shown?.has(id)) } : stored;
}

/** The words of a recording, or null when nobody asks for them. A search that fails is no reason to stop. */
async function wordsOf(
    vod: ReadVod,
    { by, upload, signal }: FindOptions,
    levels?: () => Promise<readonly number[] | null>
): Promise<RecordingTrack | NoTrack | null> {
    if (by === "signals") {
        return null;
    }

    try {
        const named = upload ? await namedUpload(upload, signal) : undefined;
        return await trackOf(vod, { levels, named, signal });
    } catch (error) {
        signal?.throwIfAborted();

        if (by === "words") {
            throw error;
        }

        out.log.warn(`The words of the recording could not be read (${String(error)}); the other signals decide`);
        return null;
    }
}

/** The clips that viewers made, which say best what was worth a clip; none is no reason to stop. */
async function clippedMoments(site: "twitch" | "kick", vodId: string, dir: string, signal?: AbortSignal) {
    try {
        const { clips } = await readViewerClips({ site, vodId, dir, signal });
        return viewerMoments(clips);
    } catch (error) {
        signal?.throwIfAborted();
        out.log.warn(`The clips that viewers made could not be read (${String(error)})`);
        return [];
    }
}

const signalNote = (hasChat: boolean, hasSound: boolean): string[] =>
    hasChat
        ? []
        : [`the chat is not loaded yet, so viewers' clips${hasSound ? " and the sound decide" : " alone decide"}`];

/**
 * The first answer comes from what loads in minutes: viewers' clips and the level of the sound. A chat that is saved
 * counts too; one that is not never holds the search up (`startChatLoad`).
 */
async function findInVod(
    source: Exclude<VodSource, { site: "youtube" }>,
    options: FindOptions
): Promise<CandidatesFile> {
    const { signal, url } = options;
    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);

    if (vod.live) {
        throw new Error(`This recording is still live; find needs the whole of it. ${recordRunningStream(url)}`);
    }

    const key = vodKey(source);
    const { streamer } = await openRecording(vod, { provider, id: key, url, signal });
    const dir = clipsDir("vods", key);
    mkdirSync(dir, { recursive: true });
    const durationSec = Math.floor(vod.durationSec);
    const toSec = Math.floor(Math.min(options.toSec ?? durationSec, durationSec));
    const fromSec = Math.floor(options.fromSec ?? 0);
    const historyFrom = Math.max(0, fromSec - CHAT_HISTORY_SEC);

    if (toSec <= fromSec) {
        throw new Error("The range is empty or past the end of the recording");
    }

    const known = { id: key, site: source.site };
    const chat = chatPathOf({ vod: known, dir, durationSec, fromSec, toSec });
    const rated = ratedWith({ ...known, chat, streamer });
    // A search by words ranks what is said alone, so it asks for no clips of viewers and scores no other signal.
    const byWords = options.by === "words";
    const events = rated.chatStamp && !byWords ? readChatEvents(chat, matcherFor(streamer)) : null;
    const clipped = byWords ? [] : await clippedMoments(source.site, source.id, dir, signal);
    let loudness: Loudness | null = null;

    if (options.sound) {
        try {
            loudness = await readVodLoudness({ vod, fromSec: historyFrom, toSec, cacheDir: dir, signal });
        } catch (error) {
            signal?.throwIfAborted();
            out.log.warn(`The sound could not be measured (${String(error)}); the other signals decide`);
        }
    }

    const measured = byWords ? undefined : readSignals(key);
    // The sound and the chat of a stream that runs at another site, over a poster: nobody could show what they mean.
    const heard = byWords
        ? []
        : findMoments({
              events,
              loudness,
              fromSec,
              toSec,
              baselineFromSec: historyFrom,
              limit: options.limit,
              isLeftOut: stillAt(measured),
          });
    const shown = measured ? momentsOfSignals(measured, { fromSec, toSec, limit: options.limit }) : [];
    const inside = clipped.filter((moment) => moment.peakSec >= fromSec && moment.peakSec < toSec);
    const hasChat = events !== null;
    const track = await wordsOf(
        { id: key, url, site: source.site, streamer, startedAt: vod.startedAt, durationSec },
        options,
        async () => savedLevels(dir, 0, durationSec)?.db ?? null
    );
    const levels = loudness?.fromSec === 0 ? loudness.db : null;
    const said = track?.from ? momentsOfTrack(key, track, { fromSec, toSec, limit: options.limit, levels }) : [];
    const note = byWords ? [] : signalNote(hasChat, loudness !== null);
    const all = byWords
        ? said
        : joinMoments(joinWords({ others: joinSignals({ heard, shown, hasChat }), said, hasChat }), inside);
    const lines = track?.from ? track.lines : null;
    const moments = withWords(asChosen(all, streamer).slice(0, options.limit), {
        vodId: key,
        lines,
        events,
        durationSec,
    }).map((moment) => ({ ...moment, reasons: [...moment.reasons, ...note] }));
    return store(
        {
            words: track ? wordsNote(track) : undefined,
            vod: {
                id: key,
                url,
                site: source.site,
                title: vod.title,
                streamer,
                durationSec: vod.durationSec,
                chat,
            },
        },
        toCandidates(moments, { key, url, lines, streamer }),
        { rated, by: options.by, lines }
    );
}

async function findInYoutube(source: VodSource, options: FindOptions): Promise<CandidatesFile> {
    const { signal, url } = options;
    const heatmap = await readYoutubeHeatmap(url, signal);
    const info = await readYoutubeInfo(url, signal);
    const durationSec = heatmap.durationSec ?? info.duration;

    if (!durationSec) {
        throw new Error("YouTube gives no length for this video");
    }

    const key = vodKey(source);
    const dir = clipsDir("vods", key);
    const streamer = info.channel ? slugOf(info.channel) : null;
    noteRecording({ id: key, site: "youtube", url, title: heatmap.title, streamer, durationSec });
    const range = {
        durationSec,
        fromSec: options.fromSec ?? 0,
        toSec: options.toSec ?? durationSec,
        limit: options.limit,
    };
    const track = await wordsOf({ id: key, url, site: "youtube", streamer, startedAt: null, durationSec }, options);
    const captions = savedCaptions(dir);
    const levels = options.sound && track?.from ? await savedYoutubeLoudness({ url, dir, durationSec, signal }) : null;
    const said = track?.from ? momentsOfTrack(key, track, { ...range, levels }) : [];
    const replayed =
        heatmap.heatmap && options.by !== "words" ? momentsOfHeatmap({ spans: heatmap.heatmap, ...range }) : [];
    let moments = said.length > 0 || replayed.length > 0 ? joinReplayed(replayed, said, heatmap.heatmap ?? []) : [];

    if (moments.length === 0 && captions && options.by !== "words") {
        moments = momentsOfCaptions({ captions, loudness: levels, ...range });
    }

    // The recording is saved even with nothing to propose, so a range can still be cut by hand.
    if (moments.length === 0) {
        out.log.warn(
            "No moment stands out: YouTube has no 'most replayed' curve and the captions mark none. Cut a range by hand."
        );
    }

    const lines = track?.from ? track.lines : null;
    const quoted = withWords(asChosen(moments, streamer), { vodId: key, lines, events: null, durationSec }).map(
        (moment) => {
            const said = captions?.lines
                .filter((line) => line.startSec < moment.toSec && line.endSec > moment.fromSec)
                .map((line) => line.text)
                .join(" ");
            const excerpt = said && said.length > 120 ? `${said.slice(0, 120)}...` : said;
            return excerpt ? { ...moment, reasons: [...moment.reasons, `said there: "${excerpt}"`] } : moment;
        }
    );
    return store(
        {
            words: track ? wordsNote(track) : undefined,
            vod: {
                id: key,
                url,
                site: "youtube",
                title: heatmap.title,
                streamer,
                durationSec,
                chat: null,
            },
        },
        toCandidates(quoted.slice(0, options.limit), { key, url, lines, streamer }),
        { rated: { chatStamp: null, tasteStamp: tasteStamp(streamer) }, by: options.by, lines }
    );
}

/** Proposes the moments of a whole recording and saves them. Nothing is cut. */
export async function findCandidates(options: FindOptions): Promise<CandidatesFile> {
    const source = vodSourceOf(options.url);
    return source.site === "youtube" ? findInYoutube(source, options) : findInVod(source, options);
}
