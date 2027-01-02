const PACKET = 188;
const SYNC = 0x47;
/** The stream ids of a video PES packet: 0xE0 to 0xEF. */
const isVideo = (id: number) => id >= 0xe0 && id <= 0xef;

/**
 * Where the first picture of an MPEG-TS segment ends: at the packet that starts the second one. Null when the bytes hold
 * no second start, so the first picture may be cut off.
 */
export function firstPictureEnd(bytes: Uint8Array): number | null {
    let videoPid: number | null = null;

    for (let at = 0; at + PACKET <= bytes.length; at += PACKET) {
        if (bytes[at] !== SYNC) {
            return null;
        }

        const starts = (bytes[at + 1] & 0x40) !== 0;
        const pid = ((bytes[at + 1] & 0x1f) << 8) | bytes[at + 2];

        if (!starts || (videoPid !== null && pid !== videoPid)) {
            continue;
        }

        const hasAdaptation = (bytes[at + 3] & 0x20) !== 0;
        const payload = at + 4 + (hasAdaptation ? 1 + bytes[at + 4] : 0);
        const isPes =
            payload + 4 <= at + PACKET && bytes[payload] === 0 && bytes[payload + 1] === 0 && bytes[payload + 2] === 1;

        if (!isPes || !isVideo(bytes[payload + 3])) {
            continue;
        }

        if (videoPid !== null) {
            return at;
        }

        videoPid = pid;
    }

    return null;
}
