import type { Reaction } from "../types";

/** The Teams reaction names that carry no code point of their own. */
const EMOJI: Record<string, string> = {
    like: "👍",
    heart: "❤️",
    laugh: "😆",
    surprised: "😮",
    sad: "😢",
    angry: "😠",
    skull: "💀",
    upsidedownface: "🙃",
    seenoevil: "🙈",
    cwl: "😂",
    think: "🤔",
    whew: "😮‍💨",
    cry: "😢",
    smile: "🙂",
    wink: "😉",
    clap: "👏",
    fire: "🔥",
    pray: "🙏",
    yes: "👍",
    no: "👎",
};

/** "like" becomes 👍, "1f389_partypopper" becomes 🎉; an unknown name stays as it is. */
export function reactionEmoji(emotion: string): string {
    const known = Object.hasOwn(EMOJI, emotion) ? EMOJI[emotion] : undefined;

    if (known) {
        return known;
    }

    const codePoints = emotion.match(/^((?:[0-9a-f]{4,6}-?)+)_/i)?.[1];

    if (codePoints) {
        const points = codePoints.split("-").map((hex) => Number.parseInt(hex, 16));

        // Above U+10FFFF fromCodePoint throws, and a lone surrogate is not a character: both keep the name.
        if (points.every((point) => point <= 0x10ffff && (point < 0xd800 || point > 0xdfff))) {
            return String.fromCodePoint(...points);
        }
    }

    return emotion;
}

export function reactionsLine(reactions: Reaction[]): string {
    return reactions
        .map((reaction) => `${reactionEmoji(reaction.emotion)}${reaction.count > 1 ? ` ${reaction.count}` : ""}`)
        .join(" · ");
}
