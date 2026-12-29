import { probeVideo } from "@genesiscz/utils/video/probe";
import { z } from "zod";
import { ALIGN_WINDOW_SEC, alignLevels, type Turn, turnsOfOther } from "./align";
import { type Clip, clipOfMovie } from "./clip";
import { type Box, boxSchema, readFacts } from "./facts";
import { readJsonFile, writeJsonFile } from "./json-file";
import { headsIn } from "./layout";
import { soundLevels } from "./loudness";
import { pairPathFor } from "./paths";

/** Two recordings of one moment: `<movie>.pair.json`, written by `tools clips pair`. */
const pairedSchema = z.object({
    other: z.object({
        movie: z.string(),
        streamer: z.string().nullable(),
        durationSec: z.number().positive(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
    }),
    /** The time in the other movie is the time in this movie plus this. */
    offsetSec: z.number(),
    by: z.enum(["clock and sound", "sound", "clock"]),
    /** The correlation of both sounds at that place. */
    score: z.number(),
    /** When the other one speaks, in the time of this movie, and where their face stands in their picture then. */
    turns: z.array(z.object({ fromSec: z.number(), toSec: z.number(), face: boxSchema.nullable() })),
});
export type Paired = z.infer<typeof pairedSchema>;

export const pairSchema = pairedSchema.extend({
    version: z.literal(1),
    movie: z.string(),
    /** A third streamer and more, for "everyone reacts". An older file has none. */
    more: z.array(pairedSchema).optional(),
});
export type Pair = z.infer<typeof pairSchema>;

export function readPair(movie: string): Pair | null {
    return readJsonFile(pairPathFor(movie), pairSchema) ?? null;
}

/** What the clocks say about the offset: each clip starts at its recording's start plus its place in the recording. */
export function clockOffset(clip: Clip | null, other: Clip | null): number | null {
    const startOf = (item: Clip | null) => {
        const at = item?.source.startedAt ? Date.parse(item.source.startedAt) : Number.NaN;
        return item && Number.isFinite(at) ? at / 1000 + item.source.fromSec : null;
    };
    const own = startOf(clip);
    const theirs = startOf(other);
    return own === null || theirs === null ? null : own - theirs;
}

function faceDuring(movie: string, turn: Turn, offsetSec: number): Box | null {
    const facts = readFacts(movie);
    const heads = facts ? headsIn(facts, turn.fromSec + offsetSec, turn.toSec + offsetSec) : [];
    return heads.length > 0
        ? heads.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[heads.length >> 1].box
        : null;
}

export async function pairMovies({
    movie,
    other,
    more = [],
    signal,
}: {
    movie: string;
    other: string;
    more?: readonly string[];
    signal?: AbortSignal;
}): Promise<Pair> {
    const own = await probeVideo({ input: movie, hdr: "allow", signal });
    const levels = await soundLevels({ path: movie, windowSec: ALIGN_WINDOW_SEC, signal });
    const ownSec = own.durationUs / 1e6;
    const first = await alignOther({ movie, ownSec, levels, other, signal });
    const rest: Paired[] = [];

    for (const path of more) {
        rest.push(await alignOther({ movie, ownSec, levels, other: path, signal }));
    }

    return writeJsonFile(pairPathFor(movie), pairSchema, {
        version: 1,
        movie,
        ...first,
        ...(rest.length > 0 ? { more: rest } : {}),
    });
}

/** Where the other recording lies: by the sound when it is sure, else by the clocks, with the fit at that place. */
export function placeOther({
    levels,
    other,
    guessSec,
}: {
    levels: readonly number[];
    other: readonly number[];
    guessSec: number | null;
}): { offsetSec: number; by: Paired["by"]; score: number } | null {
    const found = alignLevels({ levels, other, guessSec });

    if (found?.sure) {
        return { offsetSec: found.offsetSec, by: guessSec === null ? "sound" : "clock and sound", score: found.score };
    }

    if (guessSec === null) {
        return null;
    }

    const there = alignLevels({ levels, other, guessSec, reachSec: 0 });
    return { offsetSec: guessSec, by: "clock", score: there?.score ?? 0 };
}

/** `offsetSec` is the time in the other movie at the start of this one. */
export const haveSharedTime = ({ offsetSec, ownSec, otherSec }: Record<"offsetSec" | "ownSec" | "otherSec", number>) =>
    offsetSec < otherSec && offsetSec + ownSec > 0;

async function alignOther({
    movie,
    ownSec,
    levels,
    other,
    signal,
}: {
    movie: string;
    ownSec: number;
    levels: readonly number[];
    other: string;
    signal?: AbortSignal;
}): Promise<Paired> {
    const clip = clipOfMovie(movie) ?? null;
    const otherClip = clipOfMovie(other) ?? null;
    const guessSec = clockOffset(clip, otherClip);
    const info = await probeVideo({ input: other, hdr: "allow", signal });
    const otherSec = info.durationUs / 1e6;

    // The clocks of two sites differ by some seconds, so a small gap is not yet two different moments.
    if (guessSec !== null && (guessSec > otherSec + 30 || guessSec < -ownSec - 30)) {
        throw new Error(
            `These clips are not of one moment: their recordings put them ${Math.abs(guessSec).toFixed(0)} s apart`
        );
    }

    const otherLevels = await soundLevels({ path: other, windowSec: ALIGN_WINDOW_SEC, signal });
    const place = placeOther({ levels, other: otherLevels, guessSec });

    if (!place) {
        throw new Error(
            "The two sounds have no clear place in common, and the clips do not both know when their recording started"
        );
    }

    const { offsetSec } = place;

    // The allowance above is for the two clocks. A pair has to have some time in common.
    if (!haveSharedTime({ offsetSec, ownSec, otherSec })) {
        throw new Error(
            `These clips share no time: the second recording lies ${Math.abs(offsetSec).toFixed(0)} s from this one`
        );
    }

    return {
        other: {
            movie: other,
            streamer: otherClip?.streamer ?? null,
            durationSec: otherSec,
            width: info.displayWidth || info.width,
            height: info.displayHeight || info.height,
        },
        ...place,
        turns: turnsOfOther({ levels, other: otherLevels, offsetSec }).map((turn) => ({
            ...turn,
            face: faceDuring(other, turn, offsetSec),
        })),
    };
}
