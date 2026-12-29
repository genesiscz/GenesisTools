import type { PictureTrack, Seen } from "./picture-track";

/** What his face did during a stretch that was looked at closely, in robust units above his usual. */
export interface FaceEvidence {
    /** Frames in which his face was read; 0 when nobody looked or he hid it. */
    count: number;
    /** Null when it could not be read or compared with his usual, which says nothing about a calm face. */
    mouth: number | null;
    smile: number | null;
    eyes: number | null;
    brows: number | null;
    /** How much his mouth moved: 0 while it stays as it is, null when too few frames show it. */
    talks: number | null;
}

const share = (values: number[], at: number): number | null =>
    values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(at * values.length))] ?? null;

const addRead = (values: number[], value: number | null | undefined) => {
    if (value !== null && value !== undefined) {
        values.push(value);
    }
};

/** Smaller spreads than these are the noise of the landmark model and not a calm face. */
export const FACE_FLOOR = { mouthGap: 0.04, mouthWide: 0.05, corners: 0.02, eyesOpen: 0.03, brows: 0.03 };

/** How much wider and higher the corners of his mouth stand than usual, in robust units. */
export function smileOf(picture: PictureTrack, seen: Seen): number | null {
    const wide = picture.z({ seen, key: "mouthWide", floor: FACE_FLOOR.mouthWide });
    const up = picture.z({ seen, key: "corners", floor: FACE_FLOOR.corners });
    return wide === null || up === null ? null : 0.5 * wide + 0.5 * up;
}

export function faceEvidence({
    picture,
    fromSec,
    toSec,
}: {
    picture: PictureTrack | null;
    fromSec: number;
    toSec: number;
}): FaceEvidence {
    const read: Record<"mouth" | "smile" | "eyes" | "brows" | "gap", number[]> = {
        mouth: [],
        smile: [],
        eyes: [],
        brows: [],
        gap: [],
    };
    let count = 0;

    if (picture) {
        for (let i = picture.indexAt(fromSec); i < picture.frames.length && picture.frames[i].atSec <= toSec; i++) {
            const seen = picture.seen[i];

            if (!seen) {
                continue;
            }

            count++;
            addRead(read.mouth, picture.z({ seen, key: "mouthGap", floor: FACE_FLOOR.mouthGap }));
            addRead(read.smile, smileOf(picture, seen));
            addRead(read.eyes, picture.z({ seen, key: "eyesOpen", floor: FACE_FLOOR.eyesOpen }));
            addRead(read.brows, picture.z({ seen, key: "brows", floor: FACE_FLOOR.brows }));
            addRead(read.gap, seen.face.mouthGap);
        }
    }

    return {
        count,
        mouth: share(read.mouth, 0.8),
        smile: share(read.smile, 0.8),
        eyes: share(read.eyes, 0.8),
        brows: share(read.brows, 0.8),
        talks: read.gap.length < 3 ? null : (share(read.gap, 0.9) ?? 0) - (share(read.gap, 0.1) ?? 0),
    };
}
