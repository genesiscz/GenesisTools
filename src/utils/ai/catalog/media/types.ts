import type { JSONValue } from "@ai-sdk/provider";
import { mediaCostUsd } from "@genesiscz/utils/ai/llm-cost";
import { z } from "zod";

export const MEDIA_KINDS = ["video", "image", "speech"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];
/** JSON data all the way down, so a stored value is read back as it was: no NaN, no function, no hole. */
export const jsonSchema = z.custom<JSONValue>((value) => z.json().safeParse(value).success);
/** A file that goes in. The hash names its content, so the same picture under another path is the same ask. */
export const fileRefSchema = z.object({ path: z.string(), sha: z.string() });
export type FileRef = z.infer<typeof fileRefSchema>;

/** One ask, in the words of the AI SDK's call options. */
export const mediaAskSchema = z.object({
    kind: z.enum(MEDIA_KINDS),
    /** What is asked for, or the words to speak. */
    prompt: z.string().min(1),
    seconds: z.number().positive().optional(),
    aspect: z.string().optional(),
    size: z.string().optional(),
    sound: z.boolean().optional(),
    seed: z.number().int().optional(),
    firstFrame: fileRefSchema.optional(),
    lastFrame: fileRefSchema.optional(),
    references: z.array(fileRefSchema).optional(),
    voice: z.string().optional(),
    language: z.string().optional(),
    /** The model's own settings; they travel in providerOptions. */
    options: z.record(z.string(), jsonSchema).optional(),
});
export type MediaAsk = z.infer<typeof mediaAskSchema>;

/** What a model can be asked. The window draws its controls from it, and the planner filters with shapeProblems. */
export interface MediaShape {
    /** `only`: the model makes these lengths and nothing between them. */
    seconds?: { min: number; max: number; only?: readonly number[] };
    aspects?: readonly string[];
    sizes?: readonly string[];
    sound?: true;
    firstFrame?: true;
    lastFrame?: true;
    references?: number;
    /** The sizes that are left when reference pictures or a last picture go in. Absent: all. */
    referenceSizes?: readonly string[];
    languages?: readonly string[];
    wordTimes?: true;
    /** The only voices that may be named. Absent: the engine lists them. A voice that imitates a real person is never in it. */
    voices?: readonly string[];
}
/** What comes with a voice. The rule of a post reads the row and never the name of a provider. */
export interface VoiceTerms {
    /** May a video with this voice be posted? */
    publish: boolean;
    /** Where that stands, in one sentence for the person. */
    why: string;
    /** A line that the description must have. */
    credit?: string;
    /** The post must say in words that the voice is made by AI. */
    sayMadeByAi?: true;
    /** A model that must be loaded to this Mac first. The download is asked for with its size. */
    downloadBytes?: number;
}

export interface MediaPrice {
    size?: string;
    /** The price with or without sound. An ask that says nothing about sound pays the one with it. */
    sound?: boolean;
    per: "second" | "picture" | "1k-chars";
    usd: number;
    /** The most for one unit, when the service names its price only as an estimate. */
    mostUsd?: number;
    perInputPictureUsd?: number;
}
/** One row per model. A new model is one row, a new provider is one file of rows that its plugin names. */
export interface MediaOffer {
    provider: string;
    model: string;
    kind: MediaKind;
    title: string;
    shape: MediaShape;
    /** Only for speech, and always for speech. */
    voice?: VoiceTerms;
    /** Null: not known, and never free. */
    price: readonly MediaPrice[] | null;
    /** What the service takes when it refuses the content. */
    refusalUsd?: number;
    /** The day the service stops it: shown before, refused from it on. */
    endsAt?: string;
    readAt: string;
    /** Runs on this Mac: one at a time, in the heavy lane of the caller. */
    heavy?: true;
}

/** Why the model cannot do the ask. Empty: it can. */
export function shapeProblems({ shape, kind, endsAt }: MediaOffer, ask: MediaAsk, today: string): string[] {
    if (kind !== ask.kind) {
        return [`it makes ${kind}, not ${ask.kind}`];
    }

    const { seconds, aspects, sizes, referenceSizes, languages, voices } = shape;
    const references = ask.references?.length ?? 0;
    const problems: Array<string | false | undefined> = [
        endsAt !== undefined && today >= endsAt && `the service stopped it on ${endsAt}`,
        seconds && secondsProblem(seconds, ask.seconds),
        ask.aspect !== undefined && aspects && !aspects.includes(ask.aspect) && `it has no ${ask.aspect}`,
        ask.size !== undefined && sizes && !sizes.includes(ask.size) && `it has no ${ask.size}`,
        kind === "video" && sizes && ask.size === undefined && `name the size: ${sizes.join(", ")}`,
        (references > 0 || ask.lastFrame !== undefined) &&
            ask.size !== undefined &&
            referenceSizes &&
            !referenceSizes.includes(ask.size) &&
            `with a last picture or reference pictures it has only ${referenceSizes.join(" and ")}`,
        ask.sound === true && kind === "video" && !shape.sound && "it makes no sound",
        ask.language !== undefined &&
            languages &&
            !languages.includes(ask.language) &&
            `it does not speak ${ask.language}`,
        ask.voice !== undefined && voices && !voices.includes(ask.voice) && `it has no voice ${ask.voice}`,
        ((ask.firstFrame && !shape.firstFrame) || (ask.lastFrame && !shape.lastFrame)) &&
            "it does not take this picture as its first or last one",
        references > (shape.references ?? 0) && `it takes ${shape.references ?? 0} reference pictures`,
        // The AI SDK would drop the references without a word, and the video would be paid all the same.
        kind === "video" &&
            references > 0 &&
            (ask.firstFrame !== undefined || ask.lastFrame !== undefined) &&
            "a first or last picture and reference pictures cannot go together",
    ];
    return problems.filter((problem) => typeof problem === "string");
}

function secondsProblem({ min, max, only }: NonNullable<MediaShape["seconds"]>, asked: number | undefined) {
    const lengths = only ? only.join(", ") : `${min} to ${max}`;

    if (asked === undefined) {
        return `name the length: ${lengths} s`;
    }

    const whole = Math.ceil(asked);
    return whole < min || whole > max || (only && !only.includes(whole)) ? `it makes ${lengths} s` : undefined;
}

export interface MediaQuote {
    /** Null: no list price is known, and a paid account refuses the ask. */
    usd: number | null;
    /** The most that the order can cost: also the fee for a refusal. This is what an order holds. */
    maxUsd: number | null;
    credits: number | null;
}

export function quoteMedia(offer: MediaOffer, ask: MediaAsk): MediaQuote {
    const row = offer.price?.find(
        ({ size, sound }) =>
            (size === undefined || size === ask.size) && (sound === undefined || sound === (ask.sound ?? true))
    );
    // A service counts whole seconds, so 5.2 s are asked for and paid as 6.
    const seconds = ask.seconds === undefined ? undefined : Math.ceil(ask.seconds);
    const units = row && { second: seconds, picture: 1, "1k-chars": ask.prompt.length / 1000 }[row.per];

    if (!row || units === undefined) {
        return { usd: null, maxUsd: null, credits: null };
    }

    const inputs = [ask.firstFrame, ask.lastFrame, ...(ask.references ?? [])].filter(Boolean).length;
    const pictures = mediaCostUsd(row.perInputPictureUsd ?? 0, inputs);
    const usd = mediaCostUsd(1, row.usd * units + pictures);
    const most = mediaCostUsd(1, (row.mostUsd ?? row.usd) * units + pictures);

    return { usd, maxUsd: Math.max(usd, most, offer.refusalUsd ?? 0), credits: null };
}
