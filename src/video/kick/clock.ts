import type { HlsMediaPlaylist } from "@genesiscz/utils/hls/playlist";
import { fetchWithCheckedRedirects } from "@genesiscz/utils/http/checked-response";
import { requireProviderMediaUrl } from "../clips/files";
import { readClipPlaylist } from "../clips/hls";
import { fetchKickText } from "./api";

/**
 * Kick's encoder stamps the first frame of a recording with this many seconds plus the distance of two keyframes, and a
 * clip keeps the stamps of its stream. Measured 2026-12-28 on 48 open recordings of 10 channels against the time in
 * their playlists: 42 within 0.1 s, the worst 3.3 s off (a stream whose first keyframes were irregular), and never worse
 * than the start that the site names (2.4 s off in the middle).
 */
const FIRST_STAMP_SEC = 60.033;
/** The stamp has 33 bits at 90 kHz, so it starts again after 26.5 hours. */
const STAMP_WRAP_SEC = 2 ** 33 / 90_000;
const MAX_WRAPS = 30;
/** The site names the start of a stream 0.9 to 5.4 s after the first frame of its recording (seen on 57 of them). */
const SITE_LATE_SEC = 8;

const TS_PACKET_BYTES = 188;
/** The first picture or sound starts within the first packets, after the tables of the stream. */
const HEAD_BYTES = TS_PACKET_BYTES * 60;

/** The presentation stamp of the first picture or sound packet in MPEG-TS bytes, in seconds; null when there is none. */
export function firstStampSec(bytes: Uint8Array): number | null {
    for (let at = 0; at + TS_PACKET_BYTES <= bytes.length && bytes[at] === 0x47; at += TS_PACKET_BYTES) {
        const startsUnit = (bytes[at + 1] & 0x40) !== 0;
        const adaptation = (bytes[at + 3] & 0x20) !== 0 ? 1 + bytes[at + 4] : 0;
        const pes = at + 4 + adaptation;
        const isMedia = bytes[pes] === 0 && bytes[pes + 1] === 0 && bytes[pes + 2] === 1 && bytes[pes + 3] >= 0xc0;

        if (!startsUnit || !isMedia || pes + 14 > at + TS_PACKET_BYTES || (bytes[pes + 7] & 0x80) === 0) {
            continue;
        }

        const [a, b, c, d, e] = bytes.subarray(pes + 9, pes + 14);
        // 33 bits: a shift would cut them to 32.
        return (((a >> 1) & 7) * 2 ** 30 + (b << 22) + ((c >> 1) << 15) + (d << 7) + (e >> 1)) / 90_000;
    }

    return null;
}

/**
 * The stream time of a recording's first frame, from the stamp of one of its clips. Null when it does not fit the start
 * that the site names, because then this stream does not follow the rule.
 */
export function vodStartFromStamp({
    stampSec,
    keyframeSec,
    clipStartAt,
    siteStartAt,
}: {
    stampSec: number;
    keyframeSec: number;
    clipStartAt: string;
    siteStartAt: string;
}): string | null {
    const intoVod = stampSec - FIRST_STAMP_SEC - keyframeSec;

    for (let wraps = 0; wraps <= MAX_WRAPS; wraps++) {
        const start = Date.parse(clipStartAt) - Math.round((intoVod + wraps * STAMP_WRAP_SEC) * 1000);
        const lateSec = (Date.parse(siteStartAt) - start) / 1000;

        if (lateSec >= 0 && lateSec <= SITE_LATE_SEC) {
            return new Date(start).toISOString();
        }
    }

    return null;
}

function usualPartSec(playlist: HlsMediaPlaylist): number {
    const lengths = playlist.segments.map((segment) => segment.durationSec).sort((a, b) => a - b);
    return lengths[Math.floor(lengths.length / 2)] ?? 0;
}

/** Reads the playlist and the first bytes of a clip, for a recording whose own playlist is closed. */
export async function readVodStartByClock({
    clipUrl,
    clipStartAt,
    siteStartAt,
    signal,
}: {
    clipUrl: string;
    clipStartAt: string;
    siteStartAt: string;
    signal?: AbortSignal;
}): Promise<string | null> {
    const { playlist } = await readClipPlaylist({ url: clipUrl, fetchText: fetchKickText, signal });
    const first = playlist.segments[0];

    if (!first) {
        return null;
    }

    const from = first.byteRange?.offset ?? 0;
    const { response } = await fetchWithCheckedRedirects({
        url: first.uri,
        init: { signal, headers: { Range: `bytes=${from}-${from + HEAD_BYTES - 1}` } },
        validate: (value) => {
            requireProviderMediaUrl(value, "kick");
        },
    });

    if (response.status !== 206) {
        await response.body?.cancel();
        return null;
    }

    const stampSec = firstStampSec(await response.bytes());
    return stampSec === null
        ? null
        : vodStartFromStamp({ stampSec, keyframeSec: usualPartSec(playlist), clipStartAt, siteStartAt });
}
