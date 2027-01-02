import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardParts } from "@app/video/stream/download";
import type { KnownSound } from "../signals/types";
import { printOfSound } from "./native-measure";
import { openRecording, type Recording } from "./recording";

/** The app compares a sound with four seconds of the stream at most, and one shorter than this is a click. */
const LENGTH = { least: 0.3, most: 4 };

/**
 * Makes the print of a sound that a game or an alert always plays the same way, from the place in a recording where it is
 * heard best: alone, and without a voice over it. The print goes into the `sounds` of a game pack.
 */
export async function learnSound(
    {
        url,
        id,
        fromSec,
        toSec,
        signal,
    }: { url: string; id: string; fromSec: number; toSec: number; signal?: AbortSignal },
    {
        open = openRecording,
        print = printOfSound,
    }: {
        open?: (url: string, signal?: AbortSignal) => Promise<Pick<Recording, "sound" | "durationSec">>;
        print?: typeof printOfSound;
    } = {}
): Promise<KnownSound> {
    const lengthSec = toSec - fromSec;

    if (!(lengthSec >= LENGTH.least && lengthSec <= LENGTH.most)) {
        throw new Error(
            `A sound is ${LENGTH.least} to ${LENGTH.most} s long, and this is ${Math.round(lengthSec * 100) / 100} s`
        );
    }

    const recording = await open(url, signal);

    if (toSec > recording.durationSec) {
        throw new Error("The recording ends before this sound");
    }

    const sound = await recording.sound();
    const dir = join(tmpdir(), "genesis-clips", crypto.randomUUID());
    const segments = sound.segments.filter((item) => item.fromSec < toSec && item.fromSec + item.durationSec > fromSec);

    try {
        const parts = await sound.load({ segments, dir, signal });

        if (!parts) {
            throw new Error("The site no longer has this part of the recording");
        }

        const movie = await parts.file("sound", signal);
        return await print({ movie, id, fromSec: fromSec - parts.fromSec, toSec: toSec - parts.fromSec, signal });
    } finally {
        if (existsSync(dir)) {
            discardParts(dir);
        }
    }
}
