import { rmSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { strengthOf } from "./highlights";
import { readJsonFile, writeJsonFile } from "./json-file";
import type { MomentLevel, MomentLevelName } from "./moment-level";
import { clipsDir } from "./paths";
import type { Why } from "./reasons";
import { whyFromWords } from "./reasons";

const log = logger.child({ component: "clips:moment-learn" });

/**
 * What the levels of a person teach about the order. There are few answers, so there are few features: how much was
 * laughed, and whether only the chat was surprised and nobody laughed. A surprise of the streamer himself is not in it.
 */
export const FEATURES = ["laugh", "surprise"] as const;
export type Features = Record<(typeof FEATURES)[number], number>;

const LIKED: Record<MomentLevelName, number> = { top: 1, good: 0.75, mid: 0.5, low: 0 };
/** Below this many levels, or this many on one side, nothing can be learned and the finder stays as it is. */
const LEAST_LEVELS = 12;
const LEAST_OF_A_SIDE = 3;
/** Pulls the weights to zero: a handful of answers must not turn the list around. */
const PULL = 1;
const STEPS = 2000;

export const momentModelSchema = z.object({
    version: z.literal(1),
    base: z.number(),
    weights: z.object({ laugh: z.number(), surprise: z.number() }),
    /** How many levels of a person it was learned from. */
    of: z.number().int(),
});
export type MomentModel = z.infer<typeof momentModelSchema>;

export function featuresOf(why: readonly Why[]): Features {
    const laugh = strengthOf(why, "laugh");
    return { laugh, surprise: laugh > 0 ? 0 : strengthOf(why, "surprise") };
}

const logistic = (value: number) => 1 / (1 + Math.exp(-value));

/** How likely a person likes it, from 0 to 1. */
export function likedChance({ base, weights }: MomentModel, why: readonly Why[]): number {
    const features = featuresOf(why);
    return logistic(FEATURES.reduce((sum, name) => sum + weights[name] * features[name], base));
}

export interface Example {
    why: readonly Why[];
    level: MomentLevelName;
}

/** A small logistic regression on the levels. Null: too few answers, or all on one side. */
export function learnFrom(examples: readonly Example[]): MomentModel | null {
    const low = examples.filter(({ level }) => level === "low").length;

    if (examples.length < LEAST_LEVELS || Math.min(low, examples.length - low) < LEAST_OF_A_SIDE) {
        return null;
    }

    const rows = examples.map(({ why, level }) => ({ features: featuresOf(why), liked: LIKED[level] }));
    const model = { version: 1 as const, base: 0, weights: { laugh: 0, surprise: 0 }, of: rows.length };

    for (let step = 0; step < STEPS; step++) {
        const slope = { base: 0, laugh: 0, surprise: 0 };

        for (const { features, liked } of rows) {
            const guess = logistic(
                FEATURES.reduce((sum, name) => sum + model.weights[name] * features[name], model.base)
            );
            slope.base += guess - liked;

            for (const name of FEATURES) {
                slope[name] += (guess - liked) * features[name];
            }
        }

        model.base -= slope.base / rows.length;

        for (const name of FEATURES) {
            model.weights[name] -= (slope[name] + PULL * model.weights[name]) / rows.length;
        }
    }

    return model;
}

const modelPath = () => clipsDir("moment-model.json");

export function readMomentModel(): MomentModel | null {
    try {
        return readJsonFile(modelPath(), momentModelSchema) ?? null;
    } catch (error) {
        log.warn({ error }, "the saved model of the moments cannot be read, so the finder goes without it");
        return null;
    }
}

interface Saved {
    why: readonly Why[];
    level: MomentLevel;
    reasons: readonly string[];
    fromSec: number;
    toSec: number;
}

export function saveMomentModel(moments: readonly Saved[]): void {
    const said = moments.flatMap(({ why, level, reasons, fromSec, toSec }) => {
        // A moment of an older list has its sentences only, and they still say what was heard.
        const heard = why.length > 0 ? why : whyFromWords(reasons, { fromSec, toSec });
        return level.by === "person" ? [{ why: heard, level: level.is }] : [];
    });
    const model = learnFrom(said);

    if (model) {
        writeJsonFile(modelPath(), momentModelSchema, model);
        return;
    }

    // Too few ratings now: an older model still holds ratings that a person took back.
    rmSync(modelPath(), { force: true });
}
