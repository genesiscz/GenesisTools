import { nextGreater } from "@genesiscz/utils/array";
import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { fetchKickText } from "./api";

export interface SiteWord {
    word: string;
    start: number;
    end: number;
}

interface Cue {
    at: number;
    words: string[];
}

/** A word that is last in a rolling cue stays this long at most. */
const LONGEST_WORD_SEC = 1;
/** MPEG time stamps have 33 bits at 90 kHz and start over after about 26 hours. */
const PTS_HZ = 90_000;
const PTS_WRAP_SEC = 2 ** 33 / PTS_HZ;

const secondsOf = (stamp: string) => stamp.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/** The cues of one WebVTT segment, on the clock of the video's own time stamps. */
export function readVttCues(text: string): Cue[] {
    const map = /X-TIMESTAMP-MAP=(?=.*MPEGTS:(\d+))(?=.*LOCAL:([\d:.]+))/.exec(text);
    const shift = map ? Number(map[1]) / PTS_HZ - secondsOf(map[2]) : 0;
    const lines = text.split(/\r?\n/);
    const cues: Cue[] = [];

    for (let i = 0; i < lines.length; i++) {
        const stamp = /^([\d:.]+) --> /.exec(lines[i]);

        if (!stamp) {
            continue;
        }

        const said: string[] = [];

        while (lines[i + 1]?.trim()) {
            said.push(lines[++i]);
        }

        cues.push({
            at: secondsOf(stamp[1]) + shift,
            words: said
                .join(" ")
                .replace(/<[^>]*>/g, "")
                .split(/\s+/)
                .filter(Boolean),
        });
    }

    return cues;
}

/**
 * Kick's subtitles roll: each cue shows the last two lines again with one more word. A word starts with the first cue
 * that shows it, so only what a cue adds to the one before counts.
 */
export function rollingWords(cues: readonly Cue[], videoStartSec: number): SiteWord[] {
    const starts: Array<{ word: string; start: number }> = [];
    let before: string[] = [];

    // The time stamps wrap, so their own order is not the order of the video.
    const inVideo = cues.map(({ at, words }) => {
        const fromStart = at - videoStartSec;
        return { at: fromStart < -PTS_WRAP_SEC / 2 ? fromStart + PTS_WRAP_SEC : fromStart, words };
    });

    for (const cue of inVideo.sort((a, b) => a.at - b.at)) {
        let kept = Math.min(before.length, cue.words.length);

        while (kept > 0 && before.slice(-kept).join(" ") !== cue.words.slice(0, kept).join(" ")) {
            kept--;
        }

        // Subtitles come in ten second parts, which can begin before the video does.
        for (const word of cue.at < -0.5 ? [] : cue.words.slice(kept)) {
            starts.push({ word, start: Math.max(0, cue.at) });
        }

        before = cue.words;
    }

    const nexts = nextGreater(starts.map(({ start }) => start));
    return starts.map(({ word, start }, index) => {
        const next = nexts[index];
        return { word, start, end: Math.min(next ?? start + LONGEST_WORD_SEC, start + LONGEST_WORD_SEC) };
    });
}

const startSchema = z.object({ format: z.object({ start_time: z.coerce.number() }) });

/** The time stamp of a playlist's first frame, which is second 0 of the file that is saved from it. */
async function videoStart(url: string, signal?: AbortSignal): Promise<number> {
    const chunks: Buffer[] = [];
    await runVideoCommand({
        command: ["ffprobe", "-v", "error", "-show_entries", "format=start_time", "-of", "json", url],
        signal,
        onStdout: (chunk) => chunks.push(Buffer.from(chunk)),
    });
    return startSchema.parse(SafeJSON.parse(Buffer.concat(chunks).toString("utf8"), { strict: true })).format
        .start_time;
}

/**
 * The subtitles that Kick made for a clip, when its channel has them (seen in English and a few other languages, never
 * in Czech or Slovak). Null when the clip has none in one of the wanted languages.
 */
export async function readKickCaptions({
    clipUrl,
    languages,
    signal,
}: {
    clipUrl: string;
    languages: readonly string[];
    signal?: AbortSignal;
}): Promise<{ language: string; words: SiteWord[] } | null> {
    const master = await fetchKickText(clipUrl, signal);
    const tracks = [...master.text.matchAll(/^#EXT-X-MEDIA:TYPE=SUBTITLES,.*$/gm)].map(([line]) => ({
        language: /LANGUAGE="([^"]+)"/.exec(line)?.[1],
        uri: /URI="([^"]+)"/.exec(line)?.[1],
    }));
    const track = languages.flatMap((language) => tracks.filter((item) => item.language === language))[0];
    const video = master.text.split(/\r?\n/).find((line) => line && !line.startsWith("#"));

    if (!track?.language || !track.uri || !video) {
        return null;
    }

    const list = await fetchKickText(new URL(track.uri, master.url).href, signal);
    const cues: Cue[] = [];

    for (const segment of list.text.split(/\r?\n/).filter((line) => line && !line.startsWith("#"))) {
        cues.push(...readVttCues((await fetchKickText(new URL(segment, list.url).href, signal)).text));
    }

    // Read first by us, so that every address in it is checked before ffprobe opens it.
    const media = await fetchKickText(new URL(video, master.url).href, signal);
    const words = rollingWords(cues, await videoStart(media.url, signal));
    return { language: track.language, words };
}
