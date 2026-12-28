import { knownClip } from "../clip";
import { clipName, nameOf, streamerName } from "../clip-name";
import { cardTitle, isCard } from "./cards";
import { filledLines } from "./fields";
import { firstSentence } from "./first-sentence";
import type { PlacedPart } from "./top-write";
import { type BuiltPart, noteOf, type Plan } from "./types";

export interface EntryWords {
    title: string;
    streamer: string | null;
    lines: string[];
}

/** What each entry is called, and the filled lines of its note. */
export function wordsOf(plan: Pick<Plan, "entries" | "defaults">): Map<string, EntryWords> {
    const clips = plan.entries.map((entry) => ({ entry, clip: knownClip(entry.clipId) }));
    const many = new Set(clips.map(({ clip }) => clip?.streamer ?? null)).size > 1;
    return new Map(
        clips.map(({ entry, clip }, index) => {
            if (!clip) {
                return [entry.id, { title: entry.clipId, streamer: null, lines: [] }];
            }

            const streamer = clip.streamer ? streamerName(clip.streamer) : null;
            const about = { number: index + 1, language: clip.language ?? "en" };
            // With several streamers a chapter says whose clip it is. A clip that nobody named has his name already.
            const isNamed = many && streamer !== null && clipName(clip).from !== "time";
            const name = firstSentence(nameOf(clip), about.language);
            const title = isNamed ? `${streamer}: ${name}` : name;
            return [entry.id, { title, streamer, lines: filledLines(noteOf(plan, entry).lines, clip, about) }];
        })
    );
}

/** Parts that lie in a movie, with the words that the plan has for them now. One that is out of the plan has none. */
export function withWords(plan: Plan, parts: readonly BuiltPart[]): PlacedPart[] {
    const words = wordsOf(plan);
    return parts.map((part) => {
        if (isCard(part.entry)) {
            return { ...part, title: cardTitle(plan, part.entry), lines: [] };
        }

        const { title, lines } = words.get(part.entry) ?? { title: "Clip", lines: [] };
        return { ...part, title, lines };
    });
}
