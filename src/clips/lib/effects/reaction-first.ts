import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, any, heShows, type Moment, rule, type Scene, signal, withWitnesses } from "../conditions";
import { signalSource } from "../conditions/signal-adapters";
import type { Box, FactsFile } from "../facts";
import { cameraIn, hasHalf, headNear, headsIn, type LayoutSpan, layoutAt, meantAt, middleOf, partsOf } from "../layout";
import { strong } from "../modes";
import { gameStops } from "../motion";
import { defineParams, type ValuesOf } from "../params";
import { soundPath } from "../sounds";
import { cameraBand } from "./band-zoom";
import { closeUps, gameWaits, LEAST_SEEN, pictureStands, regionFor, seenShare } from "./close-face";
import { sec } from "./make";
import { strongLook } from "./punch-in";
import { stillsBack } from "./rewind";
import { TEXT_LOOK_LATER, WORDS, writeText } from "./text-parts";

/** What stands at the start anyway needs no teaser: with a peak at 3 to 6 s it looks like the same thing twice. */
const MIN_BEFORE_SEC = 6;
/** With less before and after the peak it looks like a fault and not like a teaser. */
const TEASER_SEC = { before: 0.6, after: 1.5 };
/** Less of the face than this is a flash, and nobody sees what it shows. */
const LEAST_TEASER_SEC = 1.2;
/** A face this high in its camera, or in the whole stream, is large enough to carry the start of a clip. */
const LARGE_ENOUGH = { camera: 0.3, stream: 0.16 };
/** How long the picture runs back to the start, and how loud the scratch with it is. */
const WIND = { sec: 0.8, volume: 0.5, leastWaySec: 0.5 };
/** The face may clear up this long after the reaction starts: behind a cap or a hand there is nothing to tease with. */
const CLEARS_SEC = 4;
/** The last picture that moves before a stop can be the change to the pause screen itself: two samples back. */
const BEFORE_STOP_SEC = 1.2;
const LABEL_SEC = 1.8;
const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

const PARAMS = defineParams([
    {
        id: "face",
        label: "How large the face is",
        kind: "number",
        min: 0.2,
        max: 0.9,
        step: 0.02,
        unit: "percent",
        default: null,
        main: true,
        help: "The share of the height of its part of the picture",
    },
    { id: "when", label: "What comes first", kind: "span", minSec: 0.8, maxSec: 5, default: null, main: true },
    {
        id: "back",
        label: "How it goes back to the start",
        kind: "choice",
        options: [
            { id: "wind", title: "The picture runs back" },
            { id: "words", title: "Only the words" },
        ],
        default: "wind",
    },
    { ...WORDS, label: "What it says when the clip starts" },
    ...TEXT_LOOK_LATER,
]);
type Own = ValuesOf<typeof PARAMS>;

const LABELS: Record<string, (seconds: number) => string> = {
    cs: (seconds) => `O ${seconds} s dřív`,
    sk: (seconds) => `O ${seconds} s skôr`,
};
const earlier = (language: string | null, seconds: number) =>
    (LABELS[language ?? ""] ?? ((count: number) => `${count} s earlier`))(seconds);

const startOfClip = ({ context }: Scene) => Math.min(...context.kept.map((part) => part.fromSec));

const gameIn = (span: LayoutSpan | undefined) => partsOf(span).find(({ part }) => part === "game");

/**
 * The layout with which the clip opens, when the teaser borrows it: where the teaser was filmed the camera has the
 * picture alone, and the clip opens with the same camera above the game. Null: the teaser keeps its own layout.
 */
function borrowed(opens: LayoutSpan | undefined, own: LayoutSpan | undefined, face: Box): LayoutSpan | null {
    const camera = cameraIn(opens, face);
    const { x, y } = middleOf(face);
    const isHis =
        camera !== null && x > camera.x && x < camera.x + camera.width && y > camera.y && y < camera.y + camera.height;
    return opens && isHis && !gameIn(own) && gameIn(opens) ? opens : null;
}

/** The second in which his face shows most of it: the sound of a laugh starts before the head goes back. */
function faceSec({ peakSec, fromSec }: Moment, { facts }: Scene): number {
    const spans = [...signalSource("mouth").spans(facts), ...signalSource("smile").spans(facts)].filter(
        (span) => span.peakSec >= fromSec - 0.5 && span.peakSec <= peakSec + 4
    );
    return spans.sort((a, b) => b.score - a.score)[0]?.peakSec ?? peakSec;
}

const looksStrong = (facts: FactsFile, fromSec: number, toSec: number) =>
    headsIn(facts, fromSec, toSec).some(({ atSec }) => strongLook(facts, atSec));

/** The first start from `fromSec` on at which the face is there to be seen, and shows something. */
function clearStart(facts: FactsFile, fromSec: number, seenSec: number): number {
    const length = TEASER_SEC.before + TEASER_SEC.after;
    const starts = [fromSec, ...headsIn(facts, fromSec, seenSec + CLEARS_SEC).map(({ atSec }) => atSec)];
    const clear = starts.find(
        (start) => seenShare(facts, start, start + length) >= LEAST_SEEN && looksStrong(facts, start, start + length)
    );
    return clear ?? fromSec;
}

export class ReactionFirst extends ClipEffect<typeof PARAMS> {
    readonly id = "reaction-first";
    readonly title = "Reaction first";
    readonly about =
        "The clip starts with the face that reacts, close. Then it plays in its real order, and the picture says how much earlier that is.";
    readonly group = "picture";
    readonly size = "star";
    // A replay of the same moment shows what happened and not only the face, so it goes first where it fits.
    readonly worth = 0.9;
    readonly stands = "start";
    readonly needs = ["face"] as const;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["instant-replay", "three-hooks"] };
    readonly params = PARAMS;
    readonly when = all(
        // A loud voice alone shows nothing on the face, so it needs a mouth that stays open.
        withWitnesses(
            any(
                signal("laugh").over(strong(0.1)),
                signal("shout").over(strong(0.1)),
                signal("scream").over(strong(0.1)).helping(),
                all(signal("loud").over(strong(0.1)), any(signal("mouth").over(0.4), heShows()))
            )
        ),
        rule(`it comes later than ${MIN_BEFORE_SEC} s after the start`, ({ peakSec }, scene) =>
            peakSec - startOfClip(scene) >= MIN_BEFORE_SEC
                ? null
                : "it comes so early that the clip would show the same thing twice"
        ),
        rule("his face is in the picture", ({ peakSec }, { facts }) =>
            headNear(facts, peakSec) ? null : "his face is not in the picture then"
        ),
        // A person who puts it there by hand does not ask this.
        rule("his face shows it: a wide mouth, a laugh or hands on the head", ({ peakSec }, { facts }) =>
            looksStrong(facts, peakSec - TEASER_SEC.before, peakSec + CLEARS_SEC)
                ? null
                : "nothing strong shows on his face there"
        )
    );

    build(moment: Moment, own: Own, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const start = startOfClip(scene);
        const seen = faceSec(moment, scene);
        const wanted = own.when?.fromSec ?? clearStart(facts, Math.max(0, seen - TEASER_SEC.before), seen);
        const from = sec(wanted);
        const length = TEASER_SEC.before + TEASER_SEC.after;
        const to = sec(Math.min(facts.durationSec, own.when?.toSec ?? wanted + length));
        const meant = meantAt(facts, (from + to) / 2) ?? meantAt(facts, moment.peakSec);
        // The layout of the teaser as it stands now: a person may have moved it away from the reaction.
        const span = layoutAt(context.layout, (from + to) / 2);

        if (!meant) {
            return refuse("his face is not in the picture then");
        }

        const { head, isClear } = meant;

        if (!isClear && !hasHalf(span)) {
            return refuse("two people share the camera, and nobody can say whose face it is about");
        }

        if (!context.kept.some((part) => part.fromSec <= from && part.toSec >= to)) {
            return refuse("a part of it is cut away");
        }

        if (span && (from < span.fromSec || to > span.toSec)) {
            return refuse("the scene changes in the middle of it");
        }

        const during = { fromSec: start, toSec: start + LABEL_SEC };
        // The jump is measured from what was shown first: a teaser that a person moved may not hold the peak.
        const shown = own.when ? Math.min(to, Math.max(from, moment.peakSec)) : moment.peakSec;
        const text = own.text ?? earlier(context.language, Math.round(shown - start));
        const label = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.075, 0.06],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "fade", ms: 100 },
            insists: own.text !== null,
        });

        // Without these words the order would be a lie, so there is no such start.
        if ("refused" in label) {
            return refuse("there is no room at the start for the words that say how much earlier it is");
        }

        const opens = layoutAt(context.layout, start);
        // A game on pause under the face is an empty, blurred band, so only a game that moves is borrowed.
        const taken = pictureStands(scene, from, to) ? null : borrowed(opens, span, head.box);
        const within = cameraIn(taken ?? span, head.box) ?? WHOLE;

        if (!own.when) {
            const least = within === WHOLE ? LARGE_ENOUGH.stream : LARGE_ENOUGH.camera;

            if (to - from < LEAST_TEASER_SEC - 0.001) {
                return refuse("less than a second of the face is left there, and that is a flash");
            }

            if (seenShare(facts, from, to) < LEAST_SEEN) {
                return refuse("his face is out of the picture for most of that time");
            }

            if (head.box.height / within.height < least) {
                return refuse("his face is too small there to carry the start of a clip");
            }
        }

        // A borrowed layout stays as the clip has it, so the game below keeps its size.
        const region =
            (taken && cameraBand(taken, head.box)?.canvas) ?? regionFor(span, gameWaits(scene, from, to), head.box);
        const share = own.face ?? (region.height < 1 ? 0.7 : 0.55);
        const track = closeUps({ from, to, face: head.box, within, share, region }, scene);

        if (track.length === 0) {
            return refuse("his face is seen too briefly there");
        }

        const face: EditOp = {
            op: "layerAdd",
            kind: "video",
            source: "movie",
            name: "Only the face",
            crop: track[0].crop,
            ...(track.length > 1 ? { track } : {}),
            startUs: Math.round(from * 1e6),
            endUs: Math.round(to * 1e6),
            x: 0.5,
            y: region.y + region.height / 2,
            width: 1,
        };
        const game = gameIn(taken ?? undefined);
        const below: EditOp[] = game
            ? [
                  {
                      op: "layerAdd",
                      kind: "video",
                      source: "movie",
                      name: "The game below it",
                      crop: game.source,
                      startUs: face.startUs,
                      endUs: face.endUs,
                      x: game.canvas.x + game.canvas.width / 2,
                      y: game.canvas.y + game.canvas.height / 2,
                      width: game.canvas.width,
                  },
              ]
            : [];
        // The picture runs back only through the layout that the clip opens with: a later one would jump in first.
        const opened = Math.min(from, opens?.toSec ?? from);
        // A pause screen that stands at the end of it would be the first picture of the way back.
        const stop = gameStops(facts).find((at) => at > start && at < opened && pictureStands(scene, at, opened));
        const until = stop === undefined ? opened : stop - BEFORE_STOP_SEC;
        const winds = own.back === "wind" && until - start >= WIND.leastWaySec;
        const back = winds
            ? stillsBack({ earliestSec: start, latestSec: until, replayAt: start, seconds: WIND.sec }).filter((still) =>
                  context.kept.some((part) => part.fromSec <= still.from && part.toSec >= still.to)
              )
            : [];
        const scratch: EditOp[] = winds
            ? [
                  {
                      op: "voiceover",
                      at: sec(to - 0.02),
                      file: soundPath("scratch", WIND.sec),
                      volume: WIND.volume,
                      label: "Rewind",
                  },
              ]
            : [];
        return {
            ops: [
                { op: "speed", from, to, factor: 1, replayAt: 0 },
                ...back,
                ...(winds ? scratch : []),
                face,
                ...below,
                label.op,
            ],
            does: `Start with the face close from ${clockAt(from)}`,
            note: `${winds ? "The picture runs back, then" : "Then"} the clip plays from its start with "${text}" in the picture, and nothing is left out.`,
            fromSec: start,
            toSec: start + (to - from) + (winds ? WIND.sec : 0),
            values: { ...label.values, text, face: share, when: { fromSec: from, toSec: to } },
        };
    }
}

export const reactionFirst = new ReactionFirst();
