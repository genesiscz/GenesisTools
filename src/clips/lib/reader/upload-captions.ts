import { logger } from "@genesiscz/utils/logger";
import { ALIGN_WINDOW_SEC, alignLevels } from "../align";
import { type CaptionTranscript, cutCaptions } from "../captions";
import { soundLevels } from "../loudness";
import { clipsDir } from "../paths";
import { savedCaptions } from "../youtube";
import { youtubeSoundLevels } from "../youtube-sound";
import { readTwins, uploadKey } from "./uploads";

/** An upload is placed to the second, and a caption has to stand on its word. So the clip's own sound is laid over it. */
const ROOM_SEC = 5;

/**
 * The captions of the same evening on YouTube for a clip of a Twitch or Kick recording. Null: no upload shows these
 * seconds, or its sound does not fit clearly.
 */
export async function uploadCaptions({
    vodId,
    movie,
    fromSec,
    toSec,
    signal,
}: {
    vodId: string;
    movie: string;
    fromSec: number;
    toSec: number;
    signal?: AbortSignal;
}): Promise<CaptionTranscript | null> {
    for (const { id, url, parts } of readTwins(vodId)?.uploads ?? []) {
        const part = parts.find(
            ({ shiftSec, ...own }) => fromSec - shiftSec >= own.fromSec && toSec - shiftSec <= own.toSec
        );
        const captions = part ? savedCaptions(clipsDir("vods", uploadKey(id))) : null;

        if (!part || !captions) {
            continue;
        }

        const near = Math.max(0, fromSec - part.shiftSec - ROOM_SEC);
        const to = toSec - part.shiftSec + ROOM_SEC;

        try {
            const other = await youtubeSoundLevels({
                url,
                fromSec: near,
                toSec: to,
                windowSec: ALIGN_WINDOW_SEC,
                signal,
            });
            const levels = await soundLevels({ path: movie, windowSec: ALIGN_WINDOW_SEC, signal });
            const place = alignLevels({ levels, other, guessSec: ROOM_SEC, reachSec: ROOM_SEC });
            logger.info({ vodId, upload: id, place }, "[clips] the sound of an upload was laid over a clip");

            if (!place?.sure) {
                continue;
            }

            const starts = near + place.offsetSec;
            const { lines, language } = captions;
            return cutCaptions({ lines, fromSec: starts, toSec: starts + toSec - fromSec, language: language || null });
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, upload: id }, "[clips] the captions of an upload could not be placed");
        }
    }

    return null;
}
