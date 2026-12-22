import { ARENA_GAMES } from "./arena-games";
import type { SuiteName } from "./types";

export interface Published {
    suite: SuiteName;
    /** The row it stands beside: a mode, a game, or undefined for the whole suite. */
    name?: string;
    metric: string;
    value: string;
    source: string;
    /** Measured and published by somebody other than OpenAI. */
    thirdParty: boolean;
}

const REALTIME =
    "https://github.com/Wanli-Lee/awesome-skydive/blob/bbbe0d77ac191ed1068108ca91aefbde01aefb04/REALTIME.md#L14";
const ARENA =
    "https://github.com/MiG-NJU/MiniSkydive/blob/d9555039c860867c6fe27537c10f096ded5e666f/skydive-arena/README.md";
const ANNOUNCEMENT = "https://openai.com/index/meet-skydive/";

/** Skydive's numbers. They come from other machines and other targets: a direction, not a pass mark. */
export const PUBLISHED: readonly Published[] = [
    {
        suite: "dots",
        name: "still",
        metric: "reactionMs",
        value: "276 ms (Default), 178 ms (Fastest)",
        source: "third-party reports; OpenAI itself gives only 17x and 26x",
        thirdParty: true,
    },
    {
        suite: "dots",
        name: "still",
        metric: "hits",
        value: "over 300 clicks a minute on OpenAI's own target",
        source: ANNOUNCEMENT,
        thirdParty: false,
    },
    {
        suite: "dots",
        name: "moving",
        metric: "hits",
        value: "7 of 12 (one trial)",
        source: REALTIME,
        thirdParty: true,
    },
    {
        suite: "dots",
        name: "moving",
        metric: "falseClicks",
        value: "9 (one trial)",
        source: REALTIME,
        thirdParty: true,
    },
    {
        suite: "dots",
        name: "moving",
        metric: "reactionMs",
        value: "1238 ms mean of 7 hits",
        source: REALTIME,
        thirdParty: true,
    },
    { suite: "arena", metric: "score", value: "814.7", source: ARENA, thirdParty: true },
    ...ARENA_GAMES.map((game) => ({
        suite: "arena" as const,
        name: game.id,
        metric: "score",
        value: String(game.skydive),
        source: ARENA,
        thirdParty: true,
    })),
];

export function publishedFor(suite: SuiteName, metric: string, name?: string): Published | undefined {
    return PUBLISHED.find((row) => row.suite === suite && row.metric === metric && row.name === name);
}
