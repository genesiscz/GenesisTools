import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, any, heShows, type Moment, rule, type Scene, signal, withWitnesses } from "../conditions";
import { signalSource } from "../conditions/signal-adapters";
import type { Box } from "../facts";
import { cameraIn, hasHalf, headNear, layoutAt, meantAt } from "../layout";
import { strong } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { closeUps, gameWaits, regionFor } from "./close-face";
import { sec } from "./make";
import { TEXT_LOOK_LATER, WORDS, writeText } from "./text-parts";

/** What stands at the start anyway needs no teaser: with a peak at 3 to 6 s it looks like the same thing twice. */
const MIN_BEFORE_SEC = 6;
/** With less before and after the peak it looks like a fault and not like a teaser. */
const TEASER_SEC = { before: 0.6, after: 1.5 };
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

/** The second in which his face shows most of it: the sound of a laugh starts before the head goes back. */
function faceSec({ peakSec, fromSec }: Moment, { facts }: Scene): number {
    const spans = [...signalSource("mouth").spans(facts), ...signalSource("smile").spans(facts)].filter(
        (span) => span.peakSec >= fromSec - 0.5 && span.peakSec <= peakSec + 4
    );
    return spans.sort((a, b) => b.score - a.score)[0]?.peakSec ?? peakSec;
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
        )
    );

    build(moment: Moment, own: Own, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const start = startOfClip(scene);
        const seen = faceSec(moment, scene);
        const from = sec(own.when?.fromSec ?? Math.max(0, seen - TEASER_SEC.before));
        const to = sec(Math.min(facts.durationSec, own.when?.toSec ?? seen + TEASER_SEC.after));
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

        const within = cameraIn(span, head.box) ?? WHOLE;
        const region = regionFor(span, gameWaits(scene, from, to), head.box);
        const share = own.face ?? (region.height < 1 ? 0.6 : 0.42);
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
        return {
            ops: [{ op: "speed", from, to, factor: 1, replayAt: 0 }, face, label.op],
            does: `Start with the face close from ${clockAt(from)}`,
            note: `Then the clip plays from its start with "${text}" in the picture, and nothing is left out.`,
            fromSec: start,
            toSec: start + (to - from),
            values: { ...label.values, text, face: share, when: { fromSec: from, toSec: to } },
        };
    }
}

export const reactionFirst = new ReactionFirst();
