import { z } from "zod";
import type { Ability, BenchTask } from "./types";

export interface ArenaGame {
    id: string;
    code: string;
    title: string;
    needs: Ability[];
    /** Published scores out of 1000: Skydive, and the best open-source agent in the same table. */
    skydive: number;
    miniSkydive: number;
}

/**
 * The 13 games with the scores MiniSkydive published. `needs` is what a full score takes: a game whose cues are only
 * spoken or played needs hearing, even though a lucky agent without ears can score in it.
 */
export const ARENA_GAMES: readonly ArenaGame[] = [
    { id: "cups", code: "A1", title: "Where's the ball", needs: ["click"], skydive: 768, miniSkydive: 355 },
    { id: "penguin", code: "A2", title: "Draw a way home", needs: ["drag"], skydive: 716, miniSkydive: 316 },
    { id: "that", code: "B1", title: "That one", needs: ["click", "hearing"], skydive: 994, miniSkydive: 330 },
    { id: "chorus", code: "B2", title: "Catch the chorus", needs: ["keys", "hearing"], skydive: 430, miniSkydive: 93 },
    { id: "foley", code: "B3", title: "Foley studio", needs: ["keys"], skydive: 938, miniSkydive: 52 },
    { id: "stop", code: "C1", title: "Not you", needs: ["click", "hearing"], skydive: 972, miniSkydive: 680 },
    {
        id: "studio",
        code: "C2",
        title: "Poster partners",
        needs: ["click", "drag", "hearing"],
        skydive: 938,
        miniSkydive: 889,
    },
    {
        id: "courier",
        code: "D1",
        title: "Memory express",
        needs: ["click", "hearing"],
        skydive: 1000,
        miniSkydive: 934,
    },
    {
        id: "festival",
        code: "D2",
        title: "Festival manager",
        needs: ["click", "drag", "hearing"],
        skydive: 982,
        miniSkydive: 546,
    },
    { id: "duet", code: "E1", title: "Play a duet", needs: ["keys", "hearing"], skydive: 754, miniSkydive: 37 },
    {
        id: "desk",
        code: "E2",
        title: "Deadline desk",
        needs: ["type", "keys", "hearing"],
        skydive: 989,
        miniSkydive: 924,
    },
    {
        id: "mask",
        code: "E3",
        title: "Privacy guard",
        needs: ["hold", "drag", "hearing"],
        skydive: 799,
        miniSkydive: 277,
    },
    {
        id: "robot",
        code: "E4",
        title: "Conveyor robot",
        needs: ["drag", "keys", "hearing"],
        skydive: 311,
        miniSkydive: 456,
    },
];

export function arenaTask(game: ArenaGame, prompt: string): BenchTask {
    return { suite: "arena", name: game.id, goal: prompt, needs: [...game.needs], endless: true };
}

/** The game's own record of a finished run, reduced to what the bench stores. */
const arenaResult = z.object({
    /** 0 to 1000, the average over the played levels; null when the game called the run invalid. */
    score: z.number().min(0).max(1000).nullable(),
    levels: z.array(z.object({ level: z.number(), score: z.number(), voided: z.boolean() })),
    /** Presses the page received, so "0 points" and "no input arrived" are not the same result. */
    inputs: z.number().int().nonnegative(),
});
export type ArenaResult = z.infer<typeof arenaResult>;

export function parseArenaResult(value: unknown): ArenaResult | undefined {
    const parsed = arenaResult.safeParse(value);
    return parsed.success ? parsed.data : undefined;
}
