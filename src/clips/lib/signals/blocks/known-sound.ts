import { eventsOf } from "../series";
import { STEP_SEC } from "../tracks";
import { ClipSignal, type KnownSound, type SignalInput, type SignalNeed, type SignalSpan } from "../types";

export interface SoundRule {
    sound: KnownSound;
    /** How strong a moment it is, 0..1. */
    score: number;
    say: string;
}

/**
 * From here on it is the sound. In 20 minutes of a real stream the four other times of one alert fitted with 0.50 to
 * 0.57 under his voice, its own echo with 0.37, and nothing else came over 0.32.
 */
const FITS = 0.43;
const SURE_FIT = 0.55;

/** A sound that a game always plays the same way: the horn of a win, the voice of the announcer. */
export abstract class KnownSoundSignal extends ClipSignal {
    override readonly group = "game" as const;
    override readonly reason = "game" as const;
    override readonly needs: readonly SignalNeed[] = ["sound"];
    abstract readonly rules: readonly SoundRule[];

    override get sounds(): readonly KnownSound[] {
        return this.rules.map((rule) => rule.sound);
    }

    measure({ tracks }: SignalInput): SignalSpan[] {
        return tracks
            ? this.rules.flatMap(({ sound, score, say }) =>
                  eventsOf(tracks.known(sound.id), { open: FITS, keep: FITS, gap: 2 }).map(
                      ({ from, to, peak, top }) => ({
                          fromSec: from * STEP_SEC,
                          toSec: to * STEP_SEC,
                          peakSec: peak * STEP_SEC,
                          score,
                          sure: top >= SURE_FIT ? 0.95 : 0.7,
                          say,
                      })
                  )
              )
            : [];
    }
}
