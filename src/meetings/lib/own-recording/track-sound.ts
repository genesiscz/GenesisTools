import { existsSync } from "node:fs";
import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";
import { pieceSpan, type SoundPiece } from "../sound";
import { SPEECH_RATE } from "./listen";
import type { UnreadFiles } from "./unread";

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

    // A decoder can pass full scale by a little, and the model refuses that. In place: an hour is 230 MB.
    for (let index = 0; index < samples.length; index++) {
        samples[index] = Math.max(-1, Math.min(1, samples[index]!));
    }

    return samples;
}

/** The sound of one of our tracks by the seconds of the transcript. It is read forward, so few pieces stay decoded. */
export class TrackSound {
    private readonly decoded = new Map<SoundPiece, Float32Array>();

    constructor(
        private readonly pieces: readonly SoundPiece[],
        private readonly signal?: AbortSignal,
        /** Gets the files that the decoder refuses. Their time is silence then, and the caller says so. */
        private readonly unread?: UnreadFiles
    ) {}

    /** The pieces that hold sound of this time, in order. A removed file holds none, and an unread one neither. */
    piecesIn(fromSec: number, toSec: number): SoundPiece[] {
        return this.pieces.filter((piece) => {
            const span = pieceSpan(piece);
            return (
                span.fromSec < toSec && span.toSec > fromSec && !this.unread?.has(piece.path) && existsSync(piece.path)
            );
        });
    }

    /** Samples at `SPEECH_RATE`; silence where no piece holds the time. Without `unread`, a piece that does not decode throws. */
    async samples(fromSec: number, toSec: number): Promise<Float32Array> {
        const target = new Float32Array(Math.max(0, Math.round((toSec - fromSec) * SPEECH_RATE)));

        for (const piece of this.piecesIn(fromSec, toSec)) {
            const sound = await this.decode(piece).catch((error: unknown) => {
                if (this.unread?.add(piece.path, error)) {
                    return undefined;
                }

                throw error;
            });

            if (!sound) {
                continue;
            }

            const offset = Math.round((piece.zeroSec - fromSec) * SPEECH_RATE);
            // Only the file's seconds that `zeroSec` holds for: a clock step cuts one file into two pieces.
            const first = Math.round((piece.stretch?.fromSec ?? 0) * SPEECH_RATE);
            const end = piece.stretch ? Math.round(piece.stretch.toSec * SPEECH_RATE) : sound.length;
            const from = Math.max(first, -offset);
            const to = Math.min(sound.length, end, target.length - offset);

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

        // Never silence in place of a failure that nobody notes: the caller would publish it and cache what was heard.
        const sound = await decodePiece(piece, this.signal);
        this.decoded.set(piece, sound);

        for (const old of [...this.decoded.keys()].slice(0, -KEPT_PIECES)) {
            this.decoded.delete(old);
        }

        return sound;
    }
}
