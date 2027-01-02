import type { ClipEffect } from "./clip-effect";

/** The chapters of the effects page, in its order. */
export const EFFECT_GROUPS = ["chat", "words", "picture", "sound", "guards", "two-streams"] as const;
export type EffectGroup = (typeof EFFECT_GROUPS)[number];

const UNPROVEN = "Nobody has checked it on real clips yet.";

const CUT_OUT = "It needs him cut out of the picture. The app does that when it looks at the clip.";
const SECOND_CLIP = "It needs a second clip of the same moment: File, Pair With Another Clip.";

/** The effects whose text for the terminal names a command. In the window a person gets the place to click. */
const FOR_THE_WINDOW: Readonly<Record<string, string>> = {
    "acting-captions": "Writes what he says, in the style that you choose.",
    "before-after": "The first try above and this one below. Name the first try under File, Pair With Another Clip.",
    "call-split": `Two faces above each other, the one who speaks larger. ${SECOND_CLIP}`,
    "cut-out": `The picture stops on a reaction, the background goes grey and the person stays in colour. ${CUT_OUT}`,
    "depth-move": `The picture stops, and the person comes nearer than the room behind them. ${CUT_OUT}`,
    "chat-storm": "When the chat explodes, its real messages fly in around him. Names never show.",
    "dictionary-card": "A rare word gets a card with its meaning. Ask Claude for the words under Hook.",
    "everyone-reacts": `Shows every streamer's face at the same second. ${SECOND_CLIP}`,
    "fact-check": "A stamp on a claim that you checked and gave a source for, under Hook.",
    "hook-text": "The first words on the picture. Write them under Hook, or ask Claude there.",
    "inner-voice": "In a pause, one made-up thought, marked as such. Ask Claude for it under Hook.",
    "tracked-mark":
        "A circle or an arrow goes with the thing that you pointed at. Point at it under View, Follow a Thing.",
    "two-sides": `Cuts to the other streamer while they speak. ${SECOND_CLIP}`,
    "word-behind": `The loudest word stands huge behind the person for about a second. ${CUT_OUT}`,
};

export const windowAbout = ({ id, about }: Pick<ClipEffect, "id" | "about">) => FOR_THE_WINDOW[id] ?? about;

/** Why an effect waits until a person switches it on; null for one that is on from the start. */
export const whyOff = ({ offAtFirst, whyOff: own }: Pick<ClipEffect, "offAtFirst" | "whyOff">): string | null =>
    offAtFirst ? (own ?? UNPROVEN) : null;
