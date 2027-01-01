import { existsSync, readFileSync } from "node:fs";
import { formatDuration } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { loadEntries } from "../archive";
import { readJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { transcribeWork } from "../prepare/words";
import { wholeStreamWords } from "../settings";
import { type SourceSite, youtubeVideoId } from "../sites";
import { captionFile, downloadCaptions, ownSubtitles } from "../youtube";
import { type Mark, markOf, parseTrack, type TrackLine } from "./track";
import { linesOfTwin } from "./twin";
import { findTwins, readTwins, type TwinSearch, type Twins, uploadKey } from "./uploads";
import type { WordsFrom } from "./words-from";

export interface RecordingTrack {
    from: WordsFrom;
    language: string | null;
    lines: TrackLine[];
    /** For a person: "the automatic captions of YouTube". */
    say: string;
}

/** Nobody wrote the words down. The work is what a transcription on this Mac would take, which only the owner starts. */
export interface NoTrack {
    from: null;
    say: string;
    soundSec: number;
    workSec: number;
}

export interface ReadVod {
    id: string;
    url: string;
    site: SourceSite;
    streamer: string | null;
    startedAt: string | null;
    durationSec: number;
}

const transcriptSchema = z.object({
    language: z.string().nullish(),
    segments: z.array(
        z.object({
            start: z.number(),
            end: z.number(),
            text: z.string(),
            words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })).nullish(),
        })
    ),
});

/** A transcript of a whole recording stands here, in the shape of a clip's transcript. */
export const recordingTranscriptPath = (vodId: string) => clipsDir("vods", vodId, "transcript.json");

const TAG = /\[([^\]]*)\]/gu;

/** Lines of a transcript. A model marks nothing but what it writes in brackets, and never a new speaker. */
export function linesOfTranscript(segments: z.infer<typeof transcriptSchema>["segments"]): TrackLine[] {
    return segments
        .filter(({ start, end }) => end > start)
        .map(({ start, end, text, words }) => ({
            fromSec: start,
            toSec: end,
            text: text.replace(TAG, " ").replace(/\s+/gu, " ").trim(),
            turns: 0,
            startsTurn: false,
            hidden: 0,
            marks: [...text.matchAll(TAG)].flatMap(([, tag]): Mark[] => {
                const kind = markOf(tag);
                return kind ? [{ atSec: start, kind }] : [];
            }),
            words: words?.map((word) => ({ fromSec: word.start, toSec: word.end, text: word.word.trim() })) ?? null,
        }));
}

/** The uploader wrote better words, and the automatic track knows who laughs and when somebody else speaks. */
export function withMarksOf(own: readonly TrackLine[], automatic: readonly TrackLine[]): TrackLine[] {
    const signs = automatic
        .filter((line) => line.turns > 0 || line.hidden > 0 || line.marks.length > 0)
        .map((line) => ({ ...line, toSec: line.fromSec, text: "", words: null }));
    return [...own, ...signs].sort((a, b) => a.fromSec - b.fromSec);
}

async function youtubeTrack(url: string, id: string, signal?: AbortSignal): Promise<RecordingTrack | null> {
    const dir = clipsDir("vods", id);
    const captions = await downloadCaptions({ url, dir, signal });
    const saved = captions && captionFile(dir);

    if (!captions || !saved) {
        return null;
    }

    const automatic = parseTrack(readFileSync(saved.file, "utf8"));
    const own = await ownSubtitles({ url, dir, language: captions.language, signal }).catch((error) => {
        signal?.throwIfAborted();
        logger.warn({ error, url }, "[clips] the uploader's own subtitles were not looked up");
        return null;
    });
    return {
        language: captions.language || null,
        ...(own
            ? {
                  from: "own-subtitles",
                  lines: withMarksOf(parseTrack(readFileSync(own, "utf8")), automatic),
                  say: "the subtitles that the uploader wrote",
              }
            : { from: "captions", lines: automatic, say: "the automatic captions of YouTube" }),
    };
}

/** A transcript that somebody made of this recording, beside it or in the archive. */
export function savedTranscript({ id, url, streamer }: ReadVod): RecordingTrack | null {
    const path = recordingTranscriptPath(id);
    const own = existsSync(path) ? readJsonFile(path, transcriptSchema) : undefined;
    const video = youtubeVideoId(url);
    const known =
        own ??
        (streamer ? loadEntries(streamer) : []).find(
            (entry) => entry.url === url || (video !== null && youtubeVideoId(entry.url) === video)
        );
    const lines = known ? linesOfTranscript(known.segments) : [];
    return lines.length > 0
        ? { from: "transcript", language: known?.language ?? null, lines, say: "a transcript that was made before" }
        : null;
}

/** The words of the uploads that show this recording, on its own clock. */
function trackOfTwins({ uploads }: Twins): RecordingTrack | null {
    const shown = uploads.filter(({ parts }) => parts.length > 0);
    const tracks = shown.flatMap(({ id, parts }) => {
        const saved = captionFile(clipsDir("vods", uploadKey(id)));
        return saved
            ? [{ language: saved.language, lines: linesOfTwin(parseTrack(readFileSync(saved.file, "utf8")), parts) }]
            : [];
    });
    const lines = tracks.flatMap((track) => track.lines).sort((a, b) => a.fromSec - b.fromSec);
    const names = shown.map(({ title }) => `"${title}"`).join(" and ");
    return lines.length > 0
        ? {
              from: "youtube-upload",
              language: tracks[0].language || null,
              lines,
              say: `the captions of the same evening on YouTube: ${names}`,
          }
        : null;
}

/** The words that lie on this Mac. Nothing is loaded. */
export function savedTrack(vod: ReadVod): RecordingTrack | null {
    const saved = vod.site === "youtube" ? captionFile(clipsDir("vods", vod.id)) : null;

    if (saved) {
        const lines = parseTrack(readFileSync(saved.file, "utf8"));
        const { language } = saved;
        return { from: "captions", language, lines, say: "the automatic captions of YouTube" };
    }

    const twins = readTwins(vod.id);
    return savedTranscript(vod) ?? (twins ? trackOfTwins(twins) : null);
}

export function noTrack(
    { durationSec }: Pick<ReadVod, "durationSec">,
    { byItself = false }: { byItself?: boolean } = {}
): NoTrack {
    const workSec = transcribeWork(durationSec);
    const length = (sec: number) => formatDuration(sec, "s", "hms");
    return {
        from: null,
        soundSec: Math.round(durationSec),
        workSec,
        say: `This recording has no words. A transcription of its ${length(durationSec)} takes about ${length(workSec)} on this Mac, and ${
            byItself
                ? "with your setting the app starts it by itself when the recording is opened or prepared."
                : "it never starts by itself."
        }`,
    };
}

/**
 * The words of a whole recording from where they are free: the captions of YouTube, a transcript that exists, or the
 * same evening on YouTube. It never transcribes.
 */
export async function trackOf(
    vod: ReadVod,
    {
        levels,
        named,
        signal,
    }: { levels?: () => Promise<readonly number[] | null>; named?: TwinSearch["named"]; signal?: AbortSignal } = {}
): Promise<RecordingTrack | NoTrack> {
    // Only a Twitch or Kick recording is written down by itself.
    const none = async () =>
        noTrack(vod, { byItself: vod.site !== "youtube" && (await wholeStreamWords()) === "by-itself" });

    if (vod.site === "youtube") {
        return (await youtubeTrack(vod.url, vod.id, signal)) ?? savedTranscript(vod) ?? (await none());
    }

    const known = savedTranscript(vod);

    if (known && !named) {
        return known;
    }

    const heard = await levels?.();

    if (!heard) {
        return savedTrack(vod) ?? (await none());
    }

    const twins = await findTwins({ vod, levels: heard, named, signal });

    for (const { id, url, parts } of twins.uploads) {
        if (parts.length > 0) {
            await downloadCaptions({ url, dir: clipsDir("vods", uploadKey(id)), signal });
        }
    }

    return trackOfTwins(twins) ?? (await none());
}
