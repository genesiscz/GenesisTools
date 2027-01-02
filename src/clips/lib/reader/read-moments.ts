import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { type CandidatesFile, readCandidates } from "../candidates";
import { viewersOf } from "../clip-context";
import { findCandidates } from "../find";
import { readVodLoudness } from "../loudness";
import { clipsDir } from "../paths";
import { plainLength } from "../plain-length";
import { readRecording } from "../recording";
import { vodSourceOf } from "../sites";
import { type FirstRequest, type TitleDoor, withoutViewers } from "../titles";
import { planOf, type Reading, readRecordingWords, savedReading } from "./reader";
import { type NoTrack, type RecordingTrack, savedTrack, trackOf } from "./recording-track";

/** As many as the page of a recording numbers. */
const CANDIDATES = 30;

export interface ReadingPlan {
    calls: number;
    /** Guesses from the length of the text. */
    inputTokens: number;
    outputTokens: number;
    /** So many of its pieces were read before, and are not asked again. */
    isDone: boolean;
    /** For the question to a person. */
    say: string;
}

const vodOf = ({ vod }: CandidatesFile) => ({
    ...{ id: vod.id, url: vod.url, site: vod.site, streamer: vod.streamer, durationSec: vod.durationSec },
    startedAt: readRecording(vod.id)?.startedAt ?? null,
});

function fileOf(vodId: string): CandidatesFile {
    const file = readCandidates(vodId);

    if (!file) {
        throw new Error(`No recording ${vodId}: open it first`);
    }

    return file;
}

/** The level of each second of a whole Twitch or Kick recording, by which an upload is placed. Loaded once. */
async function levelsOfVod({ id, url, durationSec }: ReturnType<typeof vodOf>, signal?: AbortSignal) {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        return null;
    }

    const vod = await CLIP_PROVIDERS[source.site].fetchVod(source.id, signal);
    const range = { fromSec: 0, toSec: Math.floor(durationSec) };
    return (await readVodLoudness({ vod, ...range, cacheDir: clipsDir("vods", id), signal })).db;
}

/** The words of a known recording. Only `search` looks for them on YouTube; without it what lies on this Mac counts. */
export async function wordsOfRecording(
    vodId: string,
    { search = false, signal }: { search?: boolean; signal?: AbortSignal } = {}
): Promise<RecordingTrack | NoTrack> {
    const vod = vodOf(fileOf(vodId));
    const levels = () => levelsOfVod(vod, signal);
    const known = search ? null : savedTrack(vod);
    return known ?? trackOf(vod, search ? { levels, signal } : { signal });
}

const thousands = (count: number) => `${Math.max(1, Math.round(count / 1000))} thousand`;

export function planReading(vodId: string, track: RecordingTrack): ReadingPlan {
    const { durationSec } = fileOf(vodId).vod;
    const plan = planOf({ lines: track.lines, language: track.language, fromSec: 0, toSec: durationSec });
    const length = plainLength(durationSec);
    return {
        ...plan,
        isDone: Boolean(savedReading(vodId)?.moments),
        say: `Claude Sonnet reads the words of ${length} in ${plan.calls} calls, about ${thousands(plan.inputTokens)} tokens in and ${thousands(plan.outputTokens)} out, on your Claude plan`,
    };
}

export interface ReadMomentsInput {
    vodId: string;
    track: RecordingTrack;
    door(first: FirstRequest): Promise<TitleDoor>;
    onProgress?(share: number, say: string): void;
    signal?: AbortSignal;
}

/** Reads a recording and rates its moments again with what was found. */
export async function readMoments({
    vodId,
    track,
    door,
    onProgress,
    signal,
}: ReadMomentsInput): Promise<{ reading: Reading; file: CandidatesFile }> {
    const { vod } = fileOf(vodId);
    const clean = withoutViewers(viewersOf(vod.chat), vod.streamer);
    const reading = await readRecordingWords({
        ...{ vodId, streamer: vod.streamer, language: track.language, lines: track.lines, door, signal },
        ...{ fromSec: 0, toSec: vod.durationSec },
        isForbidden: (text) => clean(text) !== text,
        onPiece: (done, all) => onProgress?.(done / (all + 1), `Reading piece ${done} of ${all}`),
    });
    return { reading, file: await findCandidates({ url: vod.url, limit: CANDIDATES, sound: true, signal }) };
}
