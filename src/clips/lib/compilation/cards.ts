import { existsSync } from "node:fs";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { type Clip, knownClip } from "../clip";
import { shownCover } from "../cover";
import { readStreamerMemory } from "../streamer-memory";
import { contentOf } from "../studio/made-files";
import { type BuiltPart, type CardLook, type Entry, FIRST_DEFAULTS, NO_CAPTIONS, NO_NOTE, type Plan } from "./types";

/**
 * The intro and the end are parts of the movie as the clips are: a drawn picture with the heads of the streamers and the
 * words. So the editor plays them, a transition goes to and from them, and a person can put something of his on them.
 */

export const CARDS = ["intro", "end"] as const;
export type CardKind = (typeof CARDS)[number];

/** No entry gets such an id: they begin with "e" and have no line in them. */
const idOf = (kind: CardKind) => `card-${kind}`;
export const isCard = (entry: string): boolean => CARDS.some((kind) => idOf(kind) === entry);
export const isClipPart = ({ entry }: Pick<BuiltPart, "entry">): boolean => !isCard(entry);
export const INTRO_ID = idOf("intro");
export const END_ID = idOf("end");

/** The colours that the two have on the page of the app. */
const COLORS: Record<CardKind, string> = { intro: "#66DDD0", end: "#FF86BB" };
/** Raise it when a card is drawn in another way. */
const CARD_RENDERER = 3;

/** Everything that is drawn on a card. */
export interface Card {
    kind: CardKind;
    words: string;
    line: string | null;
    seconds: number;
    color: string;
    /** The cut-out pictures, from left to right. */
    heads: string[];
    /** A picture of the person that stands there instead of all of it. */
    picture: string | null;
}

interface Head {
    path: string;
    quality: number;
    isShown: boolean;
}

function headOf(clip: Clip): Head | null {
    const cover = shownCover(clip, clip.streamer ? readStreamerMemory(clip.streamer) : null);
    return cover && { path: cover.person, quality: cover.quality, isShown: !cover.poster };
}

/** The cut-out head of a clip, also one that its card does not show, or null. */
export function headPicture(clipId: string): string | null {
    const clip = knownClip(clipId);
    return (clip && headOf(clip)?.path) ?? null;
}

/** The best cut-out of each streamer of the video, in the order in which they come. */
function headsOf({ entries }: Pick<Plan, "entries">, most: number): string[] {
    const best = new Map<string, Head>();

    for (const { clipId } of entries) {
        const clip = knownClip(clipId);
        const head = clip && headOf(clip);

        if (clip?.streamer && head?.isShown && head.quality > (best.get(clip.streamer)?.quality ?? -1)) {
            best.set(clip.streamer, head);
        }
    }

    return [...best.values()].slice(0, most).map(({ path }) => path);
}

/** Two fit beside each other in every shape, and a person who wants more of them chooses them. */
const USUAL_HEADS = 2;

function drawn(plan: Plan, kind: CardKind, card: Omit<Card, "kind" | "color" | "heads" | "picture">, look?: CardLook) {
    const chosen = look?.heads?.flatMap((clipId) => headPicture(clipId) ?? []);
    return {
        ...{ ...card, kind, color: look?.color ?? COLORS[kind] },
        heads: chosen ?? headsOf(plan, USUAL_HEADS),
        picture: look?.picture && existsSync(look.picture) ? look.picture : null,
    };
}

export function cardOf(plan: Plan, kind: CardKind): Card | null {
    const { intro, end } = plan;

    if (kind === "intro") {
        const { title: words = "", subtitle: line = null, seconds = 0, look } = intro ?? {};
        return intro && drawn(plan, kind, { words, line, seconds }, look);
    }

    const { text: words = "", link: line = null, seconds = 0, look } = end ?? {};
    return end && drawn(plan, kind, { words, line, seconds }, look);
}

/** Of everything that is seen on a card in this shape. */
export const cardKey = ({ heads, picture, ...card }: Card, format: string): string =>
    hashOf([CARD_RENDERER, card, heads.map(contentOf), picture && contentOf(picture), format]).slice(0, 24);

/** A card in the row of the clips: without a note and without captions, and with the usual transition to it. */
export const cardEntry = (kind: CardKind): Entry => ({
    ...{ id: idOf(kind), clipId: idOf(kind), trim: null, transition: null },
    note: { ...FIRST_DEFAULTS.note, style: NO_NOTE },
    captions: { style: NO_CAPTIONS },
});

/** The cards that this plan has, by the ids of their parts. */
export const cardEntries = (plan: Pick<Plan, CardKind>): Entry[] =>
    CARDS.flatMap((kind) => (plan[kind] ? [cardEntry(kind)] : []));

/** What the part of a card is called: its words. */
export const cardTitle = ({ intro, end }: Pick<Plan, CardKind>, entry: string): string =>
    (entry === INTRO_ID ? intro?.title : end?.text) ?? "Card";
