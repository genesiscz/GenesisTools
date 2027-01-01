import { plainWords } from "@genesiscz/utils/ai/cues/read";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../../json-file";
import { studioDir } from "../store";
import type { StudioScene, StudioVideo } from "../types";

export const GRADES = ["says-it", "says-less", "says-other", "cannot-tell"] as const;
export type Grade = (typeof GRADES)[number];

const WEIGHT: Readonly<Record<Grade, number>> = { "says-it": 0, "cannot-tell": 1, "says-less": 2, "says-other": 3 };
/** A second look at the same question never makes the answer kinder. */
export const stricterOf = <T extends { grade: Grade }>(before: T | undefined, now: T): T =>
    before && WEIGHT[before.grade] > WEIGHT[now.grade] ? before : now;

const answerSchema = z.object({
    /** Of the words, the pictures and the quotes that the judge read. */
    of: z.string(),
    grade: z.enum(GRADES),
    /** The words of the page that decide it; empty when no words do. */
    words: z.string(),
    why: z.string(),
    /** A sentence that states nothing has no sign. */
    noFact: z.boolean().default(false),
    at: z.string(),
});
export type Answer = z.infer<typeof answerSchema>;

/** File: studio/<video>/judge.json, one answer for each sentence that the judge read. */
const readingSchema = z.object({ version: z.literal(1), scenes: z.record(z.string(), answerSchema) });

const readingPath = (videoId: string) => studioDir(videoId, "judge.json");

export const savedAnswers = (videoId: string): Record<string, Answer> =>
    readJsonFile(readingPath(videoId), readingSchema)?.scenes ?? {};

export const saveAnswers = (videoId: string, scenes: Record<string, Answer>) =>
    writeJsonFile(readingPath(videoId), readingSchema, { version: 1, scenes });

/** What the judge was shown. Another word, value or quote makes it another question. */
export function askedOf(video: Pick<StudioVideo, "facts">, scene: StudioScene): string {
    const quotes = video.facts.filter(({ id }) => scene.claims.some((claim) => claim.facts.includes(id)));
    return hashOf([
        scene.say,
        scene.sayAs && plainWords(scene.sayAs),
        scene.shots.map(({ see }) => see),
        quotes.map(({ source, quote }) => [source, quote]),
    ]).slice(0, 24);
}

/** For the sign beside a sentence: it may only make it stricter. */
export interface Reading {
    says: "same" | "less" | "other";
    why: string;
}

const SIGN: Readonly<Record<Grade, Reading["says"]>> = {
    "says-it": "same",
    "says-less": "less",
    "cannot-tell": "less",
    "says-other": "other",
};

export function readingsOf(video: StudioVideo): ReadonlyMap<string, Reading> {
    const saved = savedAnswers(video.id);
    return new Map(
        video.scenes.flatMap((scene) => {
            const answer = saved[scene.id];
            return answer && !answer.noFact && answer.of === askedOf(video, scene)
                ? [[scene.id, { says: SIGN[answer.grade], why: answer.why }] as const]
                : [];
        })
    );
}
