import type { PictureTrack, Seen } from "./picture-track";

/** What his face did during a stretch that was looked at closely, in robust units above his usual. */
export interface FaceEvidence {
    /** Frames in which his face was read; 0 when nobody looked or he hid it. */
    count: number;
    mouth: number;
    smile: number;
    eyes: number;
    brows: number;
    /** How much his mouth moved: 0 while it stays as it is. */
    talks: number;
}

const share = (values: number[], at: number) =>
    values.length === 0
        ? 0
        : (values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(at * values.length))] ?? 0);

/** Smaller spreads than these are the noise of the landmark model and not a calm face. */
export const FACE_FLOOR = { mouthGap: 0.04, mouthWide: 0.05, corners: 0.02, eyesOpen: 0.03, brows: 0.03 };

/** How much wider and higher the corners of his mouth stand than usual, in robust units. */
export function smileOf(picture: PictureTrack, seen: Seen): number | null {
    const wide = picture.z(seen, "mouthWide", FACE_FLOOR.mouthWide);
    const up = picture.z(seen, "corners", FACE_FLOOR.corners);
    return wide === null || up === null ? null : 0.5 * wide + 0.5 * up;
}

export function faceEvidence(picture: PictureTrack | null, fromSec: number, toSec: number): FaceEvidence {
    const read = {
        mouth: [] as number[],
        smile: [] as number[],
        eyes: [] as number[],
        brows: [] as number[],
        gap: [] as number[],
    };
    let count = 0;

    if (picture) {
        for (let i = picture.indexAt(fromSec); i < picture.frames.length && picture.frames[i].atSec <= toSec; i++) {
            const seen = picture.seen[i];

            if (!seen) {
                continue;
            }

            count++;
            read.mouth.push(picture.z(seen, "mouthGap", FACE_FLOOR.mouthGap) ?? 0);
            read.smile.push(smileOf(picture, seen) ?? 0);
            read.eyes.push(picture.z(seen, "eyesOpen", FACE_FLOOR.eyesOpen) ?? 0);
            read.brows.push(picture.z(seen, "brows", FACE_FLOOR.brows) ?? 0);
            read.gap.push(seen.face.mouthGap ?? 0);
        }
    }

    return {
        count,
        mouth: share(read.mouth, 0.8),
        smile: share(read.smile, 0.8),
        eyes: share(read.eyes, 0.8),
        brows: share(read.brows, 0.8),
        talks: read.gap.length < 3 ? 0 : share([...read.gap], 0.9) - share([...read.gap], 0.1),
    };
}
