import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Covered, coverOf, type Said } from "../audience/cover";
import { LETTER_WAYS } from "../audience/letter-ways";
import { PICTURE_WAYS, pictureWay } from "../audience/picture-ways";
import { saidAt, saidRudely } from "../audience/said-rudely";
import { FIRST_SOUND, SOUND_WAYS, soundWay } from "../audience/sound-ways";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { defineParams, type ParamOption, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import type { SwearLevel } from "../swears";
import { sec } from "./make";
import { MOVIE_SOUND } from "./music-out";

/** Mild words weigh less, because most platforms let them pass. */
const WEIGHT: Readonly<Record<SwearLevel, number>> = { strong: 1, mild: 0.25 };
const optionsOf = (ways: ReadonlyArray<ParamOption>): ParamOption[] => ways.map(({ id, title }) => ({ id, title }));

const PARAMS = defineParams([
    {
        id: "sound",
        label: "What is heard",
        kind: "choice",
        options: optionsOf(SOUND_WAYS),
        default: null,
        main: true,
    },
    {
        id: "letters",
        label: "What is read",
        kind: "choice",
        options: optionsOf(LETTER_WAYS),
        default: "dots",
        main: true,
    },
    {
        id: "picture",
        label: "What is seen",
        kind: "choice",
        options: optionsOf(PICTURE_WAYS),
        default: "none",
        main: true,
    },
    {
        id: "loud",
        label: "How loud",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.05,
        unit: "percent",
        // A streamer's voice stands at about -20 dB; at full volume the tone would be the loudest thing in the clip.
        default: 0.5,
    },
    {
        id: "wider",
        label: "Room before and after the word",
        kind: "number",
        min: 0,
        max: 0.8,
        step: 0.01,
        unit: "seconds",
        default: null,
    },
    {
        id: "bar",
        label: "Size over the mouth",
        kind: "number",
        min: 0.6,
        max: 2,
        step: 0.05,
        unit: "times",
        default: 1,
        after: "picture",
    },
    {
        id: "instead",
        label: "The other word, or the emoji",
        kind: "text",
        maxChars: 24,
        default: null,
        after: "letters",
    },
    { id: "sticker", label: "The emoji on the mouth", kind: "text", maxChars: 8, default: null, after: "picture" },
    // The name of a sound that he brought (audience/your-sounds.ts).
    { id: "file", label: "Your sound", kind: "text", maxChars: 90, default: null, after: "sound" },
    { id: "span", label: "When it is hidden", kind: "span", minSec: 0.05, maxSec: 60, default: null },
]);

type Own = ValuesOf<typeof PARAMS>;
/** Two words begin further apart than this, and two scans of one word do not. */
const SAME_SEC = 0.06;

/** What the edit cut away is not heard, and what somebody else muted there is done. */
const isOpen = ({ fromSec, toSec }: Covered, { kept, muted = [] }: ClipContext) =>
    kept.some((part) => part.fromSec < toSec && part.toSec > fromSec) &&
    !muted.some((part) => part.fromSec <= fromSec + 0.05 && part.toSec >= toSec - 0.05);

/** Every rude word with the time that hides it, whatever hides it now. */
export function rudeCovers(facts: FactsFile, context: Pick<ClipContext, "streamer" | "swears">, wider?: number | null) {
    const said = saidRudely(facts, context);
    return said.map((item, index) =>
        coverOf(item, {
            ...{ durationSec: facts.durationSec, wider },
            ...{ before: said[index - 1]?.word, after: said[index + 1]?.word },
        })
    );
}

const rudeWord = defineFact<Said>({
    id: "swear-words",
    phrase: "a rude word is said, or YouTube took one out of its captions",
    none: ({ facts, context }) =>
        rudeCovers(facts, context).length > 0
            ? "every rude word is cut away or muted already"
            : "no rude word is heard",
    find: ({ facts, context }) =>
        rudeCovers(facts, context)
            .filter((item) => isOpen(item, context))
            .map((item) => ({
                fromSec: item.fromSec,
                toSec: item.toSec,
                peakSec: item.word.fromSec,
                score: WEIGHT[item.level ?? "strong"],
                sure: item.estimated ? 0.5 : 0.95,
                say: "not everybody may hear it",
                data: item,
            })),
});

/** The place that a moment is about: the rude word, else what is said where a person points. */
function placeOf(moment: Moment, own: Own, { facts, context }: Scene): Covered {
    // A place that a person chose borrows from the nearest rude word, and it is another word all the same.
    const found = rudeWord.of(moment);
    const isIt = found && Math.abs(found.word.fromSec - moment.peakSec) < SAME_SEC;
    const said = isIt ? found : saidAt(facts, moment.peakSec, context);
    const known = rudeCovers(facts, context, own.wider).find((item) => item.word.fromSec === said.word.fromSec);
    const cover = known ?? coverOf(said, { durationSec: facts.durationSec, wider: own.wider });
    return own.span ? { ...cover, ...own.span } : cover;
}

/** One hidden word, whatever it is: a person can hide a harmless one for a joke. */
export class Bleep extends ClipEffect<typeof PARAMS> {
    readonly id = "bleep";
    readonly title = "Hidden word";
    readonly about = "A word is hidden: a tone, a duck or silence over it, other letters, and a bar on the mouth.";
    readonly group = "sound";
    readonly needsItsMoment = true;
    readonly hasOwnList = true;
    readonly worth = 0.8;
    readonly sameSec = SAME_SEC;
    readonly limits = { perClip: 1000, apartSec: 0, notWith: [], overlap: true };
    readonly params = PARAMS;
    readonly when = rudeWord;

    build(moment: Moment, own: Own, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const place = placeOf(moment, own, scene);

        if (!isOpen(place, context)) {
            return refuse("that word is cut away or muted already");
        }

        const sound = soundWay(own.sound ?? FIRST_SOUND[context.look.mode]);
        const file = sound.file(place, { movie: facts.movie, own: own.file });
        const picture = pictureWay(own.picture);
        // Without a face there is nothing to lie on, and the word is hidden all the same.
        const drawn = picture.draw(place, { size: own.bar }, scene);
        const [from, to] = [sec(place.fromSec), sec(place.toSec)];
        const ops: EditOp[] = [
            { op: "audioMute", id: MOVIE_SOUND, from, to },
            ...(file
                ? [{ op: "voiceover", at: from, file, volume: own.loud, label: `Bleep: ${sound.id}` } as const]
                : []),
            ...(drawn ?? []),
        ];
        const what = place.text ? `"${place.text}"` : place.censored ? "a rude word" : "what is heard";
        return {
            ops,
            reason: `Hides ${what} at ${clockAt(place.word.fromSec)} with ${sound.what}${drawn && picture.what ? ` and ${picture.what}` : ""}.`,
            does: "",
            note: noteOf(place, own, picture.what !== null && !drawn),
            fromSec: place.fromSec,
            toSec: place.toSec,
            values: { sound: sound.id },
        };
    }
}

/** What a person has to know about this place. */
function noteOf({ censored, estimated }: Covered, own: Own, hasNoFace: boolean): string {
    return [
        censored ? "YouTube has taken it out of its captions." : "",
        estimated && own.wider === null && !own.span
            ? "Its time is estimated, so the sound is wider on both sides: check with the voice."
            : "",
        hasNoFace ? "No face is seen there, so nothing lies on the mouth." : "",
    ]
        .filter(Boolean)
        .join(" ");
}

export const bleep = new Bleep();
