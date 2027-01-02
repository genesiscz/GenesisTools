import { existsSync, statSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { Clip } from "./clip";
import type { ClipCard } from "./clip-card";
import { GAME_RULE, makeGameStill } from "./cover-game";
import { makeCutout } from "./cutout-scan";
import { specksIn } from "./cutout-specks";
import { type FactsFile, factsOf, readFacts } from "./facts";
import { changeJsonFile, readJsonFile, writeJsonFile } from "./json-file";
import { hasOtherSeconds, MovieChangedError, movieMark } from "./movie-mark";
import type { StreamerMemory } from "./streamer-memory";

/** The person cut out of one frame, for the card of the clip: `<movie>.cover.json`. The PNG can be made again at any time. */
const coverSchema = z.object({
    version: z.literal(1),
    /** The movie it was cut from, by size and time: a better picture gives a better cut-out. */
    of: z.string(),
    /** show: good enough by itself. poor: the check held it back. none: there is nobody to cut out. */
    verdict: z.enum(["show", "poor", "none"]),
    /** Why it is not shown, as sentences for a person. */
    reasons: z.array(z.string()),
    png: z.string().nullable(),
    atSec: z.number().nullable(),
    head: z.object({ x: z.number(), y: z.number(), width: z.number() }).nullable(),
    quality: z.number().min(0).max(1).nullable(),
    /** The game beside him, for the lower half of the card. Null: he fills the picture. Absent: nobody made it yet. */
    game: z.string().nullable().optional(),
    /** By which rule the game was chosen (GAME_RULE); absent: the first one. */
    gameRule: z.number().int().optional(),
    /** Dots of light that lie on him (cutout-specks.ts). Absent: nobody counted them yet. */
    specks: z.number().int().optional(),
    madeAt: z.string(),
});
export type Cover = z.infer<typeof coverSchema>;

export const coverPathFor = (movie: string) => `${movie}.cover.json`;
export const readCover = (movie: string): Cover | undefined => readJsonFile(coverPathFor(movie), coverSchema);

function stampOf(movie: string): string {
    const { size, mtimeMs } = statSync(movie);
    return `${size}:${Math.round(mtimeMs)}`;
}

/** A second at which his face is seen well: the one that the card was cut from, else the one with the largest head. */
export function faceSecOf(movie: string, facts: FactsFile): number | null {
    const heads = factsOf(facts, "head");
    const size = ({ box }: (typeof heads)[number]) => box.width * box.height;
    const largest = heads.reduce<(typeof heads)[number] | null>(
        (best, head) => (best && size(best) >= size(head) ? best : head),
        null
    );
    return readCover(movie)?.atSec ?? largest?.atSec ?? null;
}

/** Cuts the person out of a scanned clip, unless that is done and the picture is there. */
export async function makeCover(
    movie: string,
    options: { maxLoad: number; signal?: AbortSignal },
    cut: typeof makeCutout = makeCutout,
    still: typeof makeGameStill = makeGameStill
): Promise<Cover> {
    const facts = readFacts(movie);

    if (!facts) {
        throw new Error("Nobody looked at the clip yet");
    }

    const of = stampOf(movie);
    const saved = readCover(movie);

    if (saved?.of === of && (!saved.png || existsSync(saved.png))) {
        return (await addGameStill(movie, options.signal, still)) ?? saved;
    }

    const mark = movieMark(movie);
    const { verdict, reasons, path, atSec, head, quality } = await cut(facts, options);

    if (await hasOtherSeconds(movie, { mark, durationSec: facts.durationSec }, options.signal)) {
        throw new MovieChangedError("The clip got longer while its card was drawn, so the card stays as it was.");
    }
    const madeAt = new Date().toISOString();
    const cover = writeJsonFile(coverPathFor(movie), coverSchema, {
        ...{ version: 1 as const, of, verdict, reasons, png: path, atSec, head, quality, madeAt },
    });
    return (await addGameStill(movie, options.signal, still)) ?? cover;
}

/** Whether the card of a clip has a person and nobody has looked for the game beside him. */
export function lacksGame(movie: string): boolean {
    const cover = readCover(movie);
    const isOld = cover?.game !== null && cover?.gameRule !== GAME_RULE;
    return Boolean(cover?.png && (isOld || cover.specks === undefined || (cover.game && !existsSync(cover.game))));
}

/** The game beside the person, also for a cut-out of before 2026-12-28. A card without it is a card all the same. */
export async function addGameStill(
    movie: string,
    signal?: AbortSignal,
    still: typeof makeGameStill = makeGameStill
): Promise<Cover | null> {
    const facts = lacksGame(movie) ? readFacts(movie) : undefined;

    if (!facts) {
        return null;
    }

    const or =
        <T>(other: T, what: string) =>
        (error: unknown) => {
            signal?.throwIfAborted();
            logger.warn({ error, movie }, what);
            return other;
        };
    const game = await still(facts, signal).catch(or(null, "[clips] no picture of the game for a card"));
    const png = readCover(movie)?.png;
    const specks = png ? await specksIn(png, signal).catch(or(0, "[clips] a cut-out could not be looked at")) : 0;
    return changeJsonFile(coverPathFor(movie), coverSchema, (now) => {
        if (!now) {
            throw new Error("The cut-out of this clip is gone");
        }

        return { ...now, game, gameRule: GAME_RULE, specks };
    });
}

/**
 * What the card shows. A person's word for this clip wins, then what he said for the streamer, then the check. A cut-out
 * that is not shown is still answered, so that he can take it anyway.
 */
export function shownCover(clip: Pick<Clip, "movie" | "cover">, streamer: StreamerMemory | null): ClipCard["cover"] {
    const cover = readCover(clip.movie);

    if (!cover?.png || !cover.head || !existsSync(cover.png)) {
        return null;
    }

    const isHeldBack = streamer?.cutout === "never" || cover.verdict !== "show";
    return {
        person: cover.png,
        head: cover.head,
        // The largest picture of a streamer is the best of these, so one with snow all over it comes last.
        // Two dots can be the pattern of a shirt.
        quality: (cover.quality ?? 0) / (1 + Math.max(0, (cover.specks ?? 0) - 2) / 2),
        movie: null,
        game: cover.game && existsSync(cover.game) ? cover.game : null,
        gameMovie: null,
        poster: clip.cover === "auto" ? isHeldBack : clip.cover === "poster",
    };
}
