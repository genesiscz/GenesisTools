import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";
import { logger } from "@genesiscz/utils/logger";
import type { SoundPiece } from "../sound";
import { SPEECH_RATE } from "./listen";

const { log } = logger.scoped("meetings-own-sound");

/** The decoder's longest window. */
const WINDOW_SEC = 60;
/** A clip of half a minute touches at most three pieces, and the next clip starts in the last of them. */
const KEPT_PIECES = 4;

/** A piece at `SPEECH_RATE`, both channels of a stereo file mixed. */
export async function decodePiece(piece: SoundPiece, signal?: AbortSignal): Promise<Float32Array> {
    const parts: Float32Array[] = [];
    for (let fromSec = 0; fromSec < piece.durationSec; fromSec += WINDOW_SEC) {
        const toSec = Math.min(piece.durationSec, fromSec + WINDOW_SEC);
        parts.push(await toFloat32AudioWindow(piece.path, { fromSec, toSec, decoderThreads: 1, signal }));
    }

    const samples = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        samples.set(part, at);
        at += part.length;
    }

    // A decoder can pass full scale by a little, and the model refuses that.
    return samples.map((value) => Math.max(-1, Math.min(1, value)));
}

/** The sound of one of our tracks by the seconds of the transcript. It is read forward, so few pieces stay decoded. */
export class TrackSound {
    private readonly decoded = new Map<SoundPiece, Float32Array>();

    constructor(
        private readonly pieces: readonly SoundPiece[],
        private readonly signal?: AbortSignal
    ) {}

    /** The pieces that hold sound of this time, in order. */
    piecesIn(fromSec: number, toSec: number): SoundPiece[] {
        return this.pieces.filter(({ zeroSec, durationSec }) => zeroSec < toSec && zeroSec + durationSec > fromSec);
    }

    /** Samples at `SPEECH_RATE`; silence where no piece holds the time. */
    async samples(fromSec: number, toSec: number): Promise<Float32Array> {
        const target = new Float32Array(Math.max(0, Math.round((toSec - fromSec) * SPEECH_RATE)));

        for (const piece of this.piecesIn(fromSec, toSec)) {
            const sound = await this.decode(piece);
            const offset = Math.round((piece.zeroSec - fromSec) * SPEECH_RATE);
            const from = Math.max(0, -offset);
            const to = Math.min(sound.length, target.length - offset);

            if (from < to) {
                target.set(sound.subarray(from, to), from + offset);
            }
        }

        return target;
    }

    private async decode(piece: SoundPiece): Promise<Float32Array> {
        const known = this.decoded.get(piece);

        if (known) {
            return known;
        }

        let sound: Float32Array;

        try {
            sound = await decodePiece(piece, this.signal);
        } catch (error) {
            this.signal?.throwIfAborted();
            log.warn({ error, file: piece.path }, "a piece of our own recording does not decode; it counts as silence");
            sound = new Float32Array(0);
        }

        this.decoded.set(piece, sound);

        for (const old of [...this.decoded.keys()].slice(0, -KEPT_PIECES)) {
            this.decoded.delete(old);
        }

        return sound;
    }
}
