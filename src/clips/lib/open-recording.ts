import type { ClipProvider, Vod } from "@app/video/clips/types";
import { noteRecording, readRecording, seenVod } from "./recording";
import { slugOf } from "./slug";

/**
 * Asks whether anybody can watch a recording, and writes down the answer: the list of Twitch does not say it, so only a
 * look at the recording itself knows. Throws the reason when it is for subscribers only. Answers whose recording it is.
 */
export async function openRecording(
    vod: Vod,
    { provider, id, url, signal }: { provider: ClipProvider; id: string; url: string; signal?: AbortSignal }
): Promise<{ streamer: string }> {
    // Who watches him knows him by the name of his profile, which can differ from the one of the channel.
    const streamer = readRecording(id)?.streamer ?? slugOf(vod.channel);
    const refusal = await provider.refusal(vod, signal);
    noteRecording({ ...seenVod(vod, { id, url, streamer }), access: refusal ? "subscribers" : "open" });

    if (refusal) {
        throw new Error(refusal);
    }

    return { streamer };
}
