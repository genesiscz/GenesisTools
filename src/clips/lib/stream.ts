import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { logger } from "@genesiscz/utils/logger";
import { vodSourceOf } from "./sites";

export interface RecordingStream {
    /** An HLS address that a player can read now. The site may refuse it after some hours, so it is never saved. */
    url: string;
    /** The smallest rendition, for the pictures of the spikes. */
    previewUrl: string;
}

/** Where a recording plays from, or null when its site gives no address outside its own page (YouTube). */
export async function readRecordingStream(url: string, signal?: AbortSignal): Promise<RecordingStream | null> {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        return null;
    }

    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);
    const best = await provider.vodPlayback({ vod, signal });

    try {
        const small = await provider.vodPlayback({ vod, quality: "worst", signal });
        return { url: best.variantUrl, previewUrl: small.variantUrl };
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug({ error, url }, "[clips] the recording has one rendition only");
        return { url: best.variantUrl, previewUrl: best.variantUrl };
    }
}
