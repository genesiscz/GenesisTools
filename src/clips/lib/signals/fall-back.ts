import { faceEvidence } from "./face-evidence";
import type { PictureTrack, Seen } from "./picture-track";
import { handOnFaceOf, looksOf, type SeenFrame } from "./seen-events";
import { clamp, highestIn, round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Against the usual height of his face: he sits as always, or he is far from the camera. */
const IN_PLACE = 0.88;
const FAR = 0.65;
/** He was in his place in this many frames just before; a small window of another scene never shows him in it. */
const PLACE_FRAMES = 4;
const PLACE_WITHIN_SEC = 3;
const FAR_SEC = 0.6;
/** He is gone when nobody finds his face for this long, and no hand covers it. */
const GONE_SEC = 1.6;
const COVERED = 0.3;
/** Who stays away longer left his chair, and that is a pause. */
const MOST_SEC = 7;
/**
 * How far his head can be from where it was, in widths of his face: one look later when he falls, and when he is back
 * after he was gone. Further away it is the next scene of the stream, with his webcam in another corner.
 */
const REACH = { far: 1.2, gone: 2 };
/** He falls out of a laugh, one that is heard or seen when it begins. */
const LAUGHS = { heard: 0.4, smile: 1.5, beforeSec: 2.5, afterSec: 1 };

/** "unread": no face, and nobody looked for a hand that could cover it. */
type Where = "place" | "far" | "gone" | "unread" | "unsure";

interface Spot {
    atSec: number;
    where: Where;
    seen: Seen | null;
}

function whereIsHe(picture: PictureTrack, { frame, seen }: SeenFrame): Where {
    if (!seen) {
        // A face that is not where his ever sits belongs to the next scene, so nobody is gone.
        if (frame.faces.length > 0) {
            return "unsure";
        }

        const covered = handOnFaceOf(frame);
        return covered === null ? "unread" : covered < COVERED ? "gone" : "unsure";
    }

    const size = seen.face.box.height / Math.max(0.001, picture.usual("size", seen.home).usual);
    return size >= IN_PLACE ? "place" : size < FAR ? "far" : "unsure";
}

const middleOf = ({ face: { box } }: Seen) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** Whether both faces can be one man in one scene. */
function isNear(a: Seen, b: Seen, reach: number): boolean {
    const [from, to] = [middleOf(a), middleOf(b)];
    const { width, height } = a.face.box;
    // The boxes are shares of the picture, so a height is brought to the same measure as a width.
    const apart = Math.hypot(from.x - to.x, (from.y - to.y) * (width / Math.max(0.001, height)));
    return a.home === b.home && apart <= reach * width;
}

function laughsAt({ tracks, picture }: Pick<SignalInput, "tracks" | "picture">, atSec: number): boolean {
    const [fromSec, toSec] = [atSec - LAUGHS.beforeSec, atSec + LAUGHS.afterSec];
    const heard = tracks ? highestIn(tracks.column("laughter"), tracks.step(fromSec), tracks.step(toSec)) : null;
    return (heard ?? 0) >= LAUGHS.heard || (faceEvidence({ picture, fromSec, toSec }).smile ?? 0) >= LAUGHS.smile;
}

/** He throws himself back with a laugh, or falls out of the picture for a moment: under the table, on the floor. */
export class FallBackSignal extends ClipSignal {
    readonly id = "fall-back";
    readonly title = "Falls back or leaves the picture";
    readonly group = "body";
    readonly reason = "laugh";
    readonly needs = ["webcam"] as const;
    override readonly weight = 9;
    readonly words = {
        noun: "fall out of the picture",
        phrase: "he falls back or leaves the picture",
        none: "he stays in his place",
    };

    measure(input: SignalInput): SignalSpan[] {
        const { picture } = input;
        return picture
            ? looksOf(picture)
                  .flatMap((look) => this.inLook(picture, look))
                  .filter(({ fromSec }) => laughsAt(input, fromSec))
            : [];
    }

    private inLook(picture: PictureTrack, look: readonly SeenFrame[]): SignalSpan[] {
        const spots = look.map(
            (item): Spot => ({ atSec: item.frame.atSec, where: whereIsHe(picture, item), seen: item.seen })
        );
        const found: SignalSpan[] = [];

        for (let from = 0; from < spots.length; from++) {
            const { atSec, where } = spots[from];

            if (where !== "far" && where !== "gone") {
                continue;
            }

            let to = from;

            // The reader stops to look for hands some seconds after the face: that neither begins an absence nor ends one.
            const goesOn = (next: Where) => next === where || (where === "gone" && next === "unread");

            while (to + 1 < spots.length && goesOn(spots[to + 1].where)) {
                to++;
            }

            const lengthSec = spots[to].atSec - atSec;
            const before = spots.slice(0, from).filter((item) => atSec - item.atSec <= PLACE_WITHIN_SEC);
            const wasThere = before.filter((item) => item.where === "place").length >= PLACE_FRAMES;
            const last = before.findLast((item) => item.seen)?.seen;
            const next = spots.slice(where === "gone" ? to : from).find((item) => item.seen)?.seen;
            const isOneScene = Boolean(last && next && isNear(last, next, REACH[where]));
            const isLong = lengthSec >= (where === "gone" ? GONE_SEC : FAR_SEC);

            if (wasThere && isOneScene && isLong && lengthSec <= MOST_SEC) {
                found.push({
                    fromSec: atSec,
                    toSec: spots[to].atSec,
                    peakSec: atSec,
                    score: round(clamp(0.5 + 0.12 * lengthSec)),
                    sure: 0.85,
                    say:
                        where === "gone"
                            ? `he falls out of the picture for ${round(lengthSec, 10)} s`
                            : `he falls back in his chair for ${round(lengthSec, 10)} s`,
                });
            }

            from = to;
        }

        return found;
    }
}
