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
    const known = EMOJI[emotion];

    if (known) {
        return known;
    }

    const codePoints = emotion.match(/^((?:[0-9a-f]{4,6}-?)+)_/i)?.[1];

    if (codePoints) {
        return String.fromCodePoint(...codePoints.split("-").map((hex) => Number.parseInt(hex, 16)));
    }

    return emotion;
}

export function reactionsLine(reactions: Reaction[]): string {
    return reactions
        .map((reaction) => `${reactionEmoji(reaction.emotion)}${reaction.count > 1 ? ` ${reaction.count}` : ""}`)
        .join(" · ");
}
