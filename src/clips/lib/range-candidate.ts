import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { type Candidate, type CandidatesFile, changeCandidates, readCandidates } from "./candidates";
import { UNRATED } from "./moment-level";
import { noteRecording, seenVod } from "./recording";
import { vodKey, vodSourceOf } from "./sites";
import { slugOf } from "./slug";
import { readYoutubeInfo } from "./youtube";

/** The recording's folder with its name and length, so a range can be cut without a search for moments first. */
export async function ensureRecording(url: string, signal?: AbortSignal): Promise<string> {
    const source = vodSourceOf(url);
    const id = vodKey(source);

    if (readCandidates(id)) {
        return id;
    }

    const vod = await recordingOf(source, url, signal);
    changeCandidates(
        id,
        (now) =>
            now ?? {
                version: 1,
                vod: { id, url, ...vod, chat: null },
                foundAt: new Date().toISOString(),
                candidates: [],
            }
    );
    return id;
}

type Recording = Omit<CandidatesFile["vod"], "id" | "url" | "chat">;

async function recordingOf(
    source: ReturnType<typeof vodSourceOf>,
    url: string,
    signal?: AbortSignal
): Promise<Recording> {
    if (source.site === "youtube") {
        const info = await readYoutubeInfo(url, signal);

        if (!info.duration) {
            throw new Error("YouTube gives no length for this video");
        }

        const streamer = info.channel ? slugOf(info.channel) : null;
        const found = { site: "youtube" as const, title: info.title ?? info.id, streamer, durationSec: info.duration };
        noteRecording({ id: vodKey(source), url, ...found });
        return found;
    }

    const vod = await CLIP_PROVIDERS[source.site].fetchVod(source.id, signal);
    const streamer = slugOf(vod.channel);
    noteRecording(seenVod(vod, { id: vodKey(source), url, streamer }));
    return { site: source.site, title: vod.title, streamer, durationSec: vod.durationSec };
}

/** A range a person picked on the timeline, as a candidate of the recording, so that it cuts like a found one. */
export function addRangeCandidate(vodId: string, fromSec: number, toSec: number): Candidate {
    const file = readCandidates(vodId);

    if (!file) {
        throw new Error("Nobody looked at this recording yet. Open it first.");
    }

    if (!(toSec > fromSec && toSec <= file.vod.durationSec)) {
        throw new Error(`${fromSec} to ${toSec} s is not a range inside the ${file.vod.durationSec} s recording`);
    }

    const id = `${vodId}-range-${Math.round(fromSec)}-${Math.round(toSec)}`;
    const candidate: Candidate = {
        id,
        vodUrl: file.vod.url,
        fromSec,
        toSec,
        score: 0,
        reasons: ["Chosen by hand"],
        why: [],
        state: "new",
        level: UNRATED,
        danger: null,
    };
    const { candidates } = changeCandidates(vodId, (now = file) =>
        now.candidates.some((item) => item.id === id) ? now : { ...now, candidates: [...now.candidates, candidate] }
    );
    return candidates.find((item) => item.id === id) ?? candidate;
}
