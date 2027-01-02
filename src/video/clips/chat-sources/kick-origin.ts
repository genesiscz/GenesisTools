import { fetchKickText, fetchKickVod } from "../../kick/api";
import { readVodPlayback } from "../hls";
import type { Vod } from "../types";

/**
 * The stream time of the VOD's first frame, which the offsets of Kick's chat count from. The stream starts a few seconds
 * after that frame, so only a closed VOD with a playlist can say it exactly; else its start as Kick says it.
 */
export async function kickOrigin(vod: Vod, signal?: AbortSignal): Promise<number> {
    const info = await fetchKickVod(vod.id, signal);
    const playback = info.playlistUrl
        ? await readVodPlayback({ masterUrl: info.playlistUrl, fetchText: fetchKickText, signal })
        : null;
    return Date.parse(playback?.startAt ?? vod.startedAt);
}
