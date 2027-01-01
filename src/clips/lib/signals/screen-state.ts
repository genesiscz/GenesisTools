import type { FrameNumbers, PictureTrack } from "./picture-track";

export interface Stretch {
    fromSec: number;
    toSec: number;
}

/** Two of the key frames of a minute are enough, because small words are often misread. */
const AROUND_SEC = 45;
const LEAST_FRAMES = 2;
const LEAST_SEC = 60;

/** The minutes in which the picture shows something: a browser, a slot machine. */
export function stretchesWhere(picture: PictureTrack, shows: (frame: FrameNumbers) => boolean): Stretch[] {
    const shown = picture.frames.filter(shows).map((frame) => frame.atSec);
    const near = shown.filter(
        (atSec, i) =>
            (shown[i + LEAST_FRAMES - 1] ?? Number.POSITIVE_INFINITY) - atSec <= AROUND_SEC ||
            atSec - (shown[i - LEAST_FRAMES + 1] ?? Number.NEGATIVE_INFINITY) <= AROUND_SEC
    );
    const found: Stretch[] = [];

    for (const atSec of near) {
        const last = found.at(-1);

        if (last && atSec - last.toSec <= AROUND_SEC) {
            last.toSec = atSec;
        } else {
            found.push({ fromSec: atSec, toSec: atSec });
        }
    }

    return found.filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST_SEC);
}

export const minutesOf = ({ fromSec, toSec }: Stretch) => `${Math.max(1, Math.round((toSec - fromSec) / 60))} min`;
