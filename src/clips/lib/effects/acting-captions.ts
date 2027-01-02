import { withOwnTimes } from "@genesiscz/utils/ai/media/word-times";
import { SafeJSON } from "@genesiscz/utils/json";
import { libraryLook } from "@genesiscz/utils/recording-editor/looks";
import { gapsBetween, splitAtGaps } from "@genesiscz/utils/recording-editor/split-text";
import { textFont } from "@genesiscz/utils/recording-editor/text-fonts";
import { casedText, layoutCard, wordsOfText } from "@genesiscz/utils/recording-editor/text-layout";
import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { accentOf } from "../accent-word";
import { burnedCaptions } from "../burned-captions";
import { type CaptionCard, cardsAround, LOUD_Z } from "../caption-cards";
import { type Help, helped, helpFor, isLight } from "../caption-contrast";
import {
    FOLLOWS,
    type FollowId,
    followBlocked,
    isFollow,
    mainSide,
    type PlacedText,
    placeCards,
    type UnplacedCard,
} from "../caption-follow";
import { heldBack } from "../caption-hear";
import { glueNumbers } from "../caption-numbers";
import {
    type CaptionStyle,
    captionStyles,
    namedLook,
    readStyle,
    STYLE_PARAMS,
    styledLook,
    writeStyle,
} from "../caption-style";
import {
    hideTyped,
    loudnessOf,
    type SpokenWord,
    twoInPicture,
    withoutBleeped,
    withoutViewers,
    withSpeakers,
    withTyped,
} from "../caption-text";
import { clipOfMovie } from "../clip";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { factsOf } from "../facts";
import { bandsOf, clamp, layoutAt, partsOf } from "../layout";
import type { Mode } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { type Taken, type TextOp, takenBy, textBox, textRoom } from "../place-text";
import type { ClipContext } from "../proposals";
import { SAFE_WRAP } from "../safe-zone";
import { layoutRow } from "../scenes/layouts";
import { sec } from "./make";
import { reactionZooms } from "./punch-in";

/** Shares of the picture's width, before the style makes its letters larger or smaller. */
const SIZE = { usual: 0.084, perZ: 0.015, min: 0.078, max: 0.13, most: 0.15, least: 0.03 };
/** What a clip starts with until a person, or a rule for the streamer, names a style. */
const STYLE_OF_MODE: Record<Mode, string> = { careful: "clear", normal: "yellow-punch", wild: "comic" };
/** A card is two lines of letters at most, or it covers the picture. A style with whole sentences gets smaller ones. */
const LINES = 2;
/** So many letters are expected of a style that shows whole sentences. */
const SENTENCE_LETTERS = 40;
/** Never smaller than this share of the usual size. */
const LEAST_SHARE = 0.6;
/** Whatever is wrong with this share of the cards gets the same help for all of them, so the captions stay one thing. */
const OFTEN = 0.2;

const PARAMS = defineParams([
    { id: "style", label: "Style", kind: "choice", options: [], default: null, main: true },
    {
        id: "follow",
        label: "Where they stand",
        kind: "choice",
        options: FOLLOWS.map(({ id, title }) => ({ id, title })),
        default: null,
        main: true,
    },
    { id: "steady", label: "Captions stay in one place", kind: "switch", default: true },
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.5,
        max: 1.6,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
        part: "size",
    },
    { id: "place", label: "Place", kind: "place", default: null },
    {
        id: "words",
        label: "Words at a time",
        kind: "number",
        min: 1,
        max: 9,
        step: 1,
        unit: "count",
        default: null,
    },
    { id: "lines", label: "The words", kind: "lines", maxChars: 80, default: null },
    { id: "loud-larger", label: "Loud words are larger", kind: "switch", default: true },
    { id: "mark", label: "Colour the strongest word", kind: "switch", default: true },
    { id: "speakers", label: "A colour for each speaker", kind: "switch", default: true },
    { id: "look", label: "The whole look", kind: "look", default: null },
    ...STYLE_PARAMS,
]);
type Look = ValuesOf<typeof PARAMS>;
type StyledLook = ReturnType<typeof styledLook>;

/** On the line of a stacked picture, else in the lower part, where the streamer's captions stand. */
function wantedY(context: ClipContext, atSec: number): number {
    const span = layoutAt(context.layout, atSec);

    if (!context.streamer?.captionY && span?.kind === "parts") {
        const seam = partsOf(span).find(({ part, canvas }) => part.startsWith("camera") && canvas.width > 0.95);
        return layoutRow(span.layout).captionY ?? sec(seam ? seam.canvas.y + seam.canvas.height + 0.05 : 0.62);
    }

    if (context.streamer?.captionY || span?.kind !== "stack" || span.seam >= 1) {
        return context.streamer?.captionY ?? 0.72;
    }

    // Always on the game's side of the line between the two pictures.
    const { game } = bandsOf(span);
    return sec(span.swapped ? game.height - 0.05 : game.top + 0.05);
}

/** By the facts and the layout of a stage: about twenty effects ask in one run, and each answer lays out every card. */
const answers = new WeakMap<FactsFile, WeakMap<object, Map<string, Taken[]>>>();

/** Where the captions stand, for the other effects that draw text. */
export function captionsTaken(facts: FactsFile, context: ClipContext): Taken[] {
    // The ones that stand in the clip say it better than new ones, which would keep off themselves.
    const own = (context.standing ?? []).filter((text) => text.effect === actingCaptions.id);

    if (own.length > 0) {
        return own;
    }

    const byLayout = answers.get(facts) ?? new WeakMap<object, Map<string, Taken[]>>();
    answers.set(facts, byLayout);
    const known = byLayout.get(context.layout) ?? new Map<string, Taken[]>();
    byLayout.set(context.layout, known);
    const { standing, look } = context;
    const key = SafeJSON.stringify([context.values(actingCaptions.id, PARAMS), look, standing], { strict: true });
    const answer =
        known.get(key) ??
        takenBy(
            actingCaptions.propose(facts, context).flatMap((proposal) => proposal.ops),
            context.canvas
        );
    known.set(key, answer);
    return answer;
}

/** What is said in the clip, with how loud each word is. */
function heardIn(facts: FactsFile): SpokenWord[] {
    const zOf = loudnessOf(facts);
    const said = factsOf(facts, "word")
        .filter((word) => word.text.trim())
        .sort((a, b) => a.fromSec - b.fromSec);
    const timed = withOwnTimes(
        said.map(({ text, fromSec, toSec }) => ({ word: text.trim(), start: fromSec, end: toSec }))
    );
    return timed.flatMap(({ word, start, end }, at) =>
        end > start
            ? [{ fromSec: start, toSec: end, text: word, estimated: said[at].estimated, z: zOf(start, end) }]
            : []
    );
}

/** The words of the clip, when somebody speaks and the source has no captions of its own. */
const spoken = defineFact<SpokenWord[]>({
    id: "spoken-words",
    phrase: "somebody speaks, and the source shows no captions of its own",
    numbers: [
        {
            param: {
                id: "least-words",
                label: "How many words a clip must have",
                kind: "number",
                min: 1,
                max: 40,
                step: 1,
                unit: "count",
                default: null,
            },
            value: 6,
            loosest: "least",
        },
    ],
    none: ({ facts }, read) => {
        const count = factsOf(facts, "word").length;

        if (count === 0) {
            return "this clip has no words";
        }

        return count < read("least-words")
            ? `only ${count} words are said, and it needs ${read("least-words")}`
            : "the source shows captions of its own";
    },
    find({ facts }, read) {
        const heard = heardIn(facts);

        if (heard.length === 0 || heard.length < read("least-words") || burnedCaptions(facts).length > 0) {
            return [];
        }

        const estimated = heard.some((word) => word.estimated);
        return [
            {
                fromSec: heard[0].fromSec,
                toSec: Math.max(heard.at(-1)?.toSec ?? 0, heard[0].fromSec + 0.1),
                peakSec: heard[0].fromSec,
                score: 1,
                sure: estimated ? 0.5 : 1,
                say: "most people watch without sound",
                data: heard,
            },
        ];
    },
});

/** Speech is louder than the stream around it. Only the difference to his own usual voice makes a word large. */
function wordsToWrite(heard: readonly SpokenWord[], own: Look, { facts, context }: Scene): SpokenWord[] {
    const usual = heard.map((word) => word.z).sort((a, b) => a - b)[Math.floor(heard.length / 2)] ?? 0;
    const zOf = loudnessOf(facts);
    const clean = withoutBleeped(withoutViewers(heard, context), context).map((word) => ({
        ...word,
        z: word.z - usual,
    }));
    const named = own.speakers ? withSpeakers(clean, twoInPicture(facts, context)) : clean;
    return hideTyped(
        withTyped(named, own.lines, (from, to) => zOf(from, to) - usual),
        heard,
        context
    );
}

function styleOf(own: Look, context: ClipContext): { style: CaptionStyle; styles: CaptionStyle[] } {
    const styles = captionStyles(context.ownStyles);
    const wanted = own.style ?? STYLE_OF_MODE[context.look.mode];
    const style = styles.find((item) => item.id === wanted) ?? styles.find((item) => item.id === STYLE_OF_MODE.normal);

    if (!style) {
        throw new Error(`The library has no style ${wanted}`);
    }

    return { style, styles };
}

/** On the seam by itself where there is one: there the words hide neither his face nor the game. */
function followOf(own: Look, facts: FactsFile, context: ClipContext): FollowId {
    const asked = own.follow && isFollow(own.follow) ? own.follow : "still";
    return followBlocked(asked, facts, context) ? "still" : asked;
}

/** When each word of a card is said. A typed line keeps the times of the words that it stands for. */
function timesOf(card: CaptionCard<SpokenWord>): Array<{ from: number; to: number }> | undefined {
    const parts = card.words.map((word) => ({
        count: wordsOfText(word.text).length,
        heard: word.typed ? (word.heard ?? []) : [word],
    }));
    return parts.every(({ count, heard }) => heard.length === count)
        ? parts.flatMap(({ heard }) => heard.map((time) => ({ from: sec(time.fromSec), to: sec(time.toSec) })))
        : undefined;
}

const cutsIn = (kept: ClipContext["kept"]) =>
    gapsBetween(kept.map(({ fromSec, toSec }) => ({ from: fromSec, to: toSec })));

/** A line that a cut goes through ends where the cut begins, and its rest comes after it. */
function aroundCuts(cards: readonly TextOp[], kept: ClipContext["kept"]): TextOp[] {
    return splitAtGaps(
        cards.map((op) => ({ from: Number(op.from), to: Number(op.to), text: op.text, words: op.words, op })),
        cutsIn(kept)
    ).map(({ from, to, text, words, op }) => ({ ...op, from, to, text, ...(words ? { words } : {}) }));
}

export class ActingCaptions extends ClipEffect<typeof PARAMS> {
    readonly id = "acting-captions";
    readonly title = "Captions that act";
    readonly about =
        "What he says, in a style that you choose. A shout is large. Not for a source with captions of its own.";
    readonly group = "words";
    readonly worth = 0.75;
    readonly needs = ["words"] as const;
    readonly params = PARAMS;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["speech-bubble"] };
    readonly when = spoken;

    build(moment: Moment, own: Look, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        // Somebody who asks for captions gets them, also where the condition does not hold.
        const heard = spoken.of(moment) ?? heardIn(facts);
        const words = wordsToWrite(heard, own, scene);

        if (words.length === 0) {
            return refuse(heard.length === 0 ? "this clip has no words" : "every line of it was taken out");
        }

        const { style, styles } = styleOf(own, context);
        const styled = own.look ? namedLook(style.id, writeStyle(own.look, own)) : styledLook(style, own);
        const { card } = styled.look;
        const most = own.words ?? card.words;
        const { cards, dropped, fast } = cardsAround(
            words,
            // More words at a time need more letters, or the limit of the style would cut them off again.
            {
                words: most,
                letters: own.words && card.words ? Math.round((card.letters / card.words) * most) : card.letters,
            },
            // Rounded up it would end after the movie, and the editor would say so at every change.
            Math.floor(facts.durationSec * 100) / 100,
            cutsIn(context.kept)
        );
        const looks = new Map([[styled.id, styled.look]]);
        const room = textRoom({ facts, context, zooms: reactionZooms(facts, context), looks });
        const share = shareOf(styled.look);
        // Who says the most keeps the colour of the style, and the other one gets the second colour.
        const main = mainSide(words.map(({ speaker, text }) => ({ speaker, letters: text.length })));
        const unplaced = cards.map((item, index) =>
            captionOf({
                card: item,
                before: cards[index - 1]?.words.at(-1)?.text,
                own,
                look: styled,
                share,
                main,
                canvas: context.canvas,
                language: context.language,
            })
        );
        const follow = followOf(own, facts, context);
        const input = {
            facts,
            context,
            room,
            looks,
            wantedY: (atSec: number) => wantedY(context, atSec),
            steady: own.steady,
        };
        const chosen = own.place;
        const lay = (items: readonly UnplacedCard[]): Array<PlacedText | null> =>
            chosen ? items.map((item) => room.put(item.op, chosen)) : placeCards(follow, items, input);
        const first = lay(unplaced);
        const versions = versionsFor(styled, unplaced, (index) => {
            const [{ op }, place] = [unplaced[index], first[index]];
            const at = place?.track?.[0] ?? { x: place?.x ?? 0.5, y: place?.y ?? 0.5 };
            const shape = { ...op, size: place?.size ?? op.size };
            return place ? room.behind(textBox(shape, at, context.canvas, looks), unplaced[index]) : undefined;
        });
        const dressed = unplaced.map((item, index) => ({ ...item, op: { ...item.op, look: versions[index].id } }));

        for (const version of versions) {
            looks.set(version.id, version.look);
        }

        // An edge or a box makes a card larger, so it may need another place.
        const places = versions.every((version) => version === styled) ? first : lay(dressed);
        const placed = dressed.flatMap((item, index): TextOp[] => {
            const place = places[index];
            return place ? [{ ...item.op, ...place }] : [];
        });
        const texts = aroundCuts(placed, context.kept);

        if (texts.length === 0) {
            return refuse("the face fills the picture, so no text has room");
        }

        const used = new Map(
            versions.filter(({ id }) => texts.some((op) => op.look === id)).map((item) => [item.id, item])
        );
        const loud = cards.filter((item) => isLoud(item)).length;
        const left = unplaced.length - texts.length;
        const held = heldBack({
            movie: facts.movie,
            clip: clipOfMovie(facts.movie),
            words: heard.map((word) => word.text),
            durationSec: facts.durationSec,
        });
        return {
            ops: [
                ...(context.editorCaptions ? [{ op: "captions", show: false } as const] : []),
                // The library's own looks need no definition: the editor copies them by their name.
                ...[...used.values()]
                    .filter(({ id }) => !libraryLook(id))
                    .map(({ id, look }) => ({ op: "look", id, look }) as const),
                ...texts,
            ],
            does: `Add captions, ${words.length} words in ${cards.length} short groups${
                loud > 0 ? ` with ${loud} loud ${loud === 1 ? "one" : "ones"}` : ""
            }`,
            note:
                [
                    notesOf({ words, left, dropped, fast, double: burnedCaptions(facts).length > 0 }),
                    ...(held ? [`${held.reason} ${held.question}: ${held.command}`] : []),
                ]
                    .filter(Boolean)
                    .join(" ") || undefined,
            ...(held ? { held } : {}),
            quality: texts.length / unplaced.length,
            fromSec: words[0].fromSec,
            toSec: Math.max(words.at(-1)?.toSec ?? 0, words[0].fromSec + 0.1),
            values: {
                ...readStyle(styled.look),
                capitals: own.capitals ?? readStyle(styled.look).capitals,
                style: style.id,
                follow,
                words: most || null,
                place: { x: texts[0].x ?? 0.5, y: texts[0].y ?? 0.5 },
                lines: texts.map((text) => ({ fromSec: Number(text.from), toSec: Number(text.to), text: text.text })),
            },
            options: { style: styles.map(({ id, title }) => ({ id, title })) },
        };
    }
}

export const actingCaptions = new ActingCaptions();

const isLoud = (card: CaptionCard) => Math.max(...card.words.map((word) => word.z)) >= LOUD_Z;

function notesOf({
    words,
    left,
    dropped,
    fast,
    double,
}: {
    words: readonly SpokenWord[];
    left: number;
    dropped: number;
    fast: number;
    double: boolean;
}) {
    return [
        ...(double ? ["The picture seems to have captions of its own too."] : []),
        ...(words.some((word) => word.estimated)
            ? ["The word times are estimated, so check them with the voice."]
            : []),
        ...(left > 0
            ? [
                  `${left} ${left === 1 ? "group is" : "groups are"} left out, because the picture has no free place then.`,
              ]
            : []),
        ...(dropped > 0
            ? [
                  `${dropped} filler ${dropped === 1 ? "word is" : "words are"} left out, so that the rest can be read in time.`,
              ]
            : []),
        ...(fast > 0
            ? [`He speaks so fast that ${fast} ${fast === 1 ? "group is" : "groups are"} hard to read in time.`]
            : []),
    ].join(" ");
}

/** The look of each card, with a stronger edge or a box where nobody could read the letters on the picture. */
function versionsFor(
    styled: StyledLook,
    cards: readonly UnplacedCard[],
    behind: (index: number) => Parameters<typeof helpFor>[1]
): StyledLook[] {
    const helps = cards.map(({ op }, index) => helpFor(styled.look, behind(index), op.color));
    const needed = helps.filter((help) => help !== null);
    const common: Help = needed.includes("box") ? "box" : "edge";
    const all = needed.length / cards.length >= OFTEN ? common : null;
    // A card with a colour of its own can need the dark edge where the others need the light one.
    const versions = new Map<string, StyledLook>();
    return helps.map((own, index) => {
        const help = all ?? own;

        if (!help) {
            return styled;
        }

        const { color } = cards[index].op;
        const key = `${help}:${isLight(styled.look, color)}`;
        const version = versions.get(key) ?? namedLook(styled.id, helped(styled.look, help, color));
        versions.set(key, version);
        return version;
    });
}

/** The share of the usual size at which the longest card of a style fits into two lines. */
function shareOf(look: TextLook): number {
    const font = textFont(look.type);
    const usual = Array.from(casedText("aeinorstvlk", look), (char) => font.width(char, 1));
    const each = usual.reduce((sum, width) => sum + width, 0) / usual.length + look.type.spacing;
    const letters = look.card.letters || (look.card.words === 1 ? 1 : SENTENCE_LETTERS);
    return clamp((LINES * SAFE_WRAP) / (SIZE.usual * look.type.size * each * letters), LEAST_SHARE, 1);
}

/** So much smaller a card may be than the others before it takes a third line. */
const SMALLER_FOR_TWO = [1, 0.94, 0.88, 0.82];

/** The size at which a card needs two lines, a little smaller when it has to be; a tower has as many lines as words. */
function inTwoLines(
    card: Pick<Parameters<typeof layoutCard>[0], "text" | "look" | "accent" | "voice">,
    size: number,
    { width, height }: ClipContext["canvas"]
): number {
    const lines = (share: number) =>
        layoutCard({ ...card, px: size * share * Math.min(width, height), wrapPx: SAFE_WRAP * width }).lines.length;
    const share = card.look.card.stack ? 1 : SMALLER_FOR_TWO.find((smaller) => lines(smaller) <= LINES);
    return size * (share ?? 1);
}

/** One card as it is drawn, still without its place in the picture. */
function captionOf({
    card,
    before,
    own,
    look: { id, look },
    share,
    main,
    canvas,
    language,
}: {
    card: CaptionCard<SpokenWord>;
    before: string | undefined;
    own: Look;
    look: StyledLook;
    share: number;
    main: number | undefined;
    canvas: ClipContext["canvas"];
    language: string | null;
}): UnplacedCard {
    const { words } = card;
    const z = Math.max(...words.map((word) => word.z));
    const { typed, speaker } = words[0];
    const loud = (own.capitals ?? "loud") === "loud" && look.type.loud !== false;
    const large = loud && look.type.case === "typed" && z >= LOUD_Z && !typed;
    const said = words.map((word) => (word.typed ? glueNumbers(word.text) : word.text)).join(" ");
    const shown = typed ? said : said.replace(/[.,:;]+$/u, "");
    const usual = clamp(SIZE.usual + (own["loud-larger"] ? SIZE.perZ * z : 0), SIZE.min, SIZE.max);
    const accent = own.mark && look.accent && !typed ? accentOf(words, before) : null;
    const times = timesOf(card);
    const text = large ? shown.toLocaleUpperCase(language ?? "cs") : shown;
    const voice = z >= LOUD_Z ? ({ voice: "shout" } as const) : {};
    const written = { text, look, ...(accent === null ? {} : { accent: { word: accent } }), ...voice };
    const size = inTwoLines(written, usual * share, canvas) * own.size;
    return {
        fromSec: card.fromSec,
        toSec: card.toSec,
        ...(speaker === undefined ? {} : { speaker }),
        op: {
            op: "text",
            from: sec(card.fromSec),
            to: sec(card.toSec),
            text,
            size: sec(clamp(size, SIZE.least, SIZE.most)),
            block: { width: SAFE_WRAP, align: "center" },
            look: id,
            ...(accent === null ? {} : { accent: { word: accent } }),
            ...(times ? { words: times } : {}),
            ...voice,
            ...(speaker === undefined ? {} : { speaker: speaker === main ? 0 : 1 }),
        },
    };
}
