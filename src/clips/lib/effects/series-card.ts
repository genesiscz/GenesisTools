import { type Clip, listClips } from "../clip";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import { label } from "./words-of";

/** One colour per streamer, the same at every clip: bright enough to read on any picture. */
const COLOURS = ["#FF5C5C", "#FFB020", "#3DDC84", "#31C4FF", "#8F7BFF", "#FF6FD8", "#C8E63C", "#FF8A3D"];

const PARAMS = defineParams([
    { id: "text", label: "The large words", kind: "text", maxChars: 60, default: null, main: true },
    { id: "below", label: "The small words below", kind: "text", maxChars: 80, default: null, main: true },
    {
        id: "seconds",
        label: "How long the card stays",
        kind: "number",
        min: 0.5,
        max: 4,
        step: 0.1,
        unit: "seconds",
        default: 1,
        main: true,
    },
    { id: "line", label: "A line that grows with the clip", kind: "switch", default: true },
    { id: "color", label: "Colour of the line", kind: "color", default: null },
]);

export function colourOf(slug: string): string {
    const sum = [...slug].reduce((total, letter) => total * 31 + letter.charCodeAt(0), 7);
    return COLOURS[Math.abs(sum) % COLOURS.length];
}

/** Which clip of this streamer it is, in the order in which they were made here. */
export function episodeOf(clip: Clip, all: readonly Clip[]): number {
    return all.filter((other) => other.streamer === clip.streamer && other.createdAt < clip.createdAt).length + 1;
}

interface Episode {
    slug: string;
    name: string;
    number: number;
}

export class SeriesCard extends ClipEffect<typeof PARAMS> {
    readonly id = "series-card";
    readonly title = "Series card";
    readonly about = "A short card with the streamer and the number of the clip, and a progress line in their colour.";
    readonly group = "words";
    readonly worth = 0.3;
    readonly stands = "start";
    // It puts a card before every clip and delays the start, which is a choice for a channel and not for a clip.
    readonly offAtFirst = true;
    readonly whyOff = "It delays the start of every clip, which is a choice for a whole channel.";
    readonly params = PARAMS;
    readonly when: Condition;
    private readonly episodes: FactCondition<Episode>;

    constructor(clips: () => readonly Clip[] = listClips) {
        super();
        this.episodes = defineFact<Episode>({
            id: "episode",
            phrase: "the streamer of the clip is known",
            none: "nobody knows whose clip this is",
            find({ context }) {
                const slug = context.clip?.streamer;

                if (!context.clip || !slug) {
                    return [];
                }

                const number = episodeOf(context.clip, clips());
                const name = slug.charAt(0).toLocaleUpperCase() + slug.slice(1);
                const say = `this is clip ${number} of ${name} made here`;
                return [{ fromSec: 0, toSec: 1, peakSec: 0, score: 1, sure: 1, say, data: { slug, name, number } }];
            },
        });
        this.when = this.episodes;
    }

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { context }: Scene): Built | Refused {
        const episode = this.episodes.of(moment);

        if (!episode) {
            return refuse("nobody knows whose clip this is");
        }

        const title = own.text ?? episode.name;
        const subtitle = own.below ?? `${label(context.language, "episode")} ${episode.number}`;
        const color = own.color ?? colourOf(episode.slug);
        return {
            ops: [
                { op: "introCard", title, subtitle, seconds: own.seconds },
                ...(own.line ? [{ op: "progress", show: true, color } as const] : []),
            ],
            does: `Show the card "${title}, ${subtitle}" for ${own.seconds} s before the clip`,
            fromSec: 0,
            toSec: own.seconds,
            values: { text: title, below: subtitle, color },
        };
    }
}

export const seriesCard = new SeriesCard();
