import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type Box, type FactsFile, factsOf } from "../facts";
import { middleOf } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";

/** One second of pictures: a face on a poster flickers in and out. */
const MIN_FRAMES = 5;
/** The same face in the next picture stands no farther away than its own width. */
const SAME_FACE = 1;
const GAP_SEC = 0.7;
/** The finder boxes the face from the brows to the chin. Hair and ears tell who it is too. */
const AROUND = 0.35;

const PARAMS = defineParams([
    {
        id: "action",
        label: "What to do about it",
        kind: "choice",
        options: [
            { id: "tell", title: "Only tell me" },
            { id: "blur", title: "Blur the other faces" },
            { id: "pixelate", title: "Squares over the other faces" },
        ],
        default: "tell",
        main: true,
    },
    {
        id: "room",
        label: "Size of the blur",
        kind: "number",
        min: 0.8,
        max: 2.5,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
        after: "action",
    },
]);

type Seen = Map<number, Box[]>;

/** The faces of each looked-at picture, the largest first. */
function facesOf(facts: FactsFile): Seen {
    const seen: Seen = new Map();

    for (const head of factsOf(facts, "head").sort((a, b) => a.atSec - b.atSec)) {
        seen.set(head.atSec, [...(seen.get(head.atSec) ?? []), head.box]);
    }

    return new Map(
        [...seen].map(([atSec, boxes]) => [atSec, boxes.sort((a, b) => b.width * b.height - a.width * a.height)])
    );
}

const crowds = defineFact<{ most: number }>({
    id: "other-people",
    phrase: "{faces} faces or more show at once in a clip without a webcam window",
    none: ({ facts }) =>
        factsOf(facts, "webcam-box").length > 0
            ? "the clip has a webcam window, so it is no clip from the street"
            : "too few faces show at once",
    numbers: [
        {
            param: {
                id: "faces",
                label: "How many faces it takes",
                kind: "number",
                min: 2,
                max: 10,
                step: 1,
                unit: "count",
                default: null,
            },
            // The streamer and at least two others.
            value: 3,
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        if (factsOf(facts, "webcam-box").length > 0) {
            return [];
        }

        const seen = [...facesOf(facts)];
        const crowded = seen.filter(([, boxes]) => boxes.length >= read("faces")).map(([atSec]) => atSec);
        return crowded.length >= MIN_FRAMES
            ? [
                  {
                      fromSec: crowded[0],
                      toSec: Math.min(facts.durationSec, (crowded.at(-1) ?? crowded[0]) + 0.2),
                      peakSec: crowded[0],
                      score: 1,
                      sure: 1,
                      say: "several faces show at once",
                      data: { most: Math.max(...seen.map(([, boxes]) => boxes.length)) },
                  },
              ]
            : [];
    },
});

interface FaceTrack {
    keys: Array<{ atSec: number; box: Box }>;
}

/** Every face but the largest of each picture, followed from one picture to the next. */
function otherTracks(facts: FactsFile): FaceTrack[] {
    const tracks: FaceTrack[] = [];

    for (const [atSec, [, ...others]] of facesOf(facts)) {
        for (const box of others) {
            const at = middleOf(box);
            const same = tracks.find(({ keys }) => {
                const last = keys[keys.length - 1];
                const before = middleOf(last.box);
                const near =
                    Math.abs(before.x - at.x) < box.width * SAME_FACE && Math.abs(before.y - at.y) < box.height;
                return last.atSec < atSec && atSec - last.atSec <= GAP_SEC && near;
            });

            if (same) {
                same.keys.push({ atSec, box });
            } else {
                tracks.push({ keys: [{ atSec, box }] });
            }
        }
    }

    return tracks;
}

function around({ x, y, width, height }: Box, times: number): Box {
    const more = (1 + 2 * AROUND) * times;
    const left = Math.max(0, x + (width * (1 - more)) / 2);
    const top = Math.max(0, y + (height * (1 - more)) / 2);
    return {
        x: sec(left),
        y: sec(top),
        width: sec(Math.min(1 - left, width * more)),
        height: sec(Math.min(1 - top, height * more)),
    };
}

/**
 * Children's faces cannot be told from faces of adults: the face finder gives no age. So it only asks, and only for a
 * clip from the street (no webcam window) where several other faces show.
 */
export class OtherFaces extends ClipEffect<typeof PARAMS> {
    readonly id = "other-faces";
    readonly title = "Other faces";
    readonly about =
        "In a clip from the street, asks you to look when several other faces show. It cannot tell a child from an adult.";
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly offAtFirst = true;
    readonly params = PARAMS;
    readonly when = crowds;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts }: Scene): Built | Refused {
        const tracks = own.action === "tell" ? [] : otherTracks(facts);
        const most = crowds.of(moment)?.most ?? 0;

        if (own.action !== "tell" && tracks.length === 0) {
            return refuse("no other face was seen in this clip");
        }

        const style = own.action === "pixelate" ? "pixelate" : "blur";
        const ops = tracks.map(({ keys }): EditOp => {
            const track = keys.map(({ atSec, box }) => ({ at: sec(atSec), ...around(box, own.room) }));
            const [{ at, ...rect }] = track;
            return {
                op: "redact",
                // The pictures are a fraction of a second apart, so the blur comes a little early and stays a little.
                from: sec(at - 0.2),
                to: sec(Math.min(facts.durationSec, (track.at(-1)?.at ?? at) + 0.3)),
                rect,
                style,
                label: "Other face",
                ...(track.length > 1 ? { track } : {}),
            };
        });
        return {
            ops,
            does: "",
            reason:
                own.action === "tell"
                    ? `Up to ${most} faces show at once from ${clockAt(moment.fromSec)}. The app cannot tell a child from an adult: look, and hide the faces with one click.`
                    : `Hides every face but the largest one (${tracks.length} places). A face that turns away is not seen, so look at the whole clip.`,
        };
    }
}

export const otherFaces = new OtherFaces();
