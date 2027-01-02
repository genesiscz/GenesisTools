import { z } from "zod";
import type { Speed } from "./speeds";
import { STAGES, type Stage } from "./store";

/** What a person can ask for. Each reads what it needs, so "faces" also listens: the sound says where to look closely. */
export const MEASURE_GROUPS = ["voice", "game", "faces"] as const;
export type MeasureGroup = (typeof MEASURE_GROUPS)[number];

const STAGES_OF: Record<MeasureGroup, readonly Stage[]> = {
    voice: ["listen"],
    game: ["listen", "glance", "look", "read"],
    faces: ["listen", "look", "close"],
};

const STAGE_TITLES: Record<Stage, string> = {
    listen: "listen to the voice and the sounds",
    glance: "look at the smallest picture",
    look: "look at him every ten seconds",
    read: "read what the game writes",
    close: "look closely where something happened",
};

export const stagesFor = (groups: readonly MeasureGroup[]): Stage[] =>
    STAGES.filter((stage) => groups.some((group) => STAGES_OF[group].includes(stage)));

/** The first guess: 28 hours on an M4 Max on 2026-12-28 with other work beside it. A run replaces it with its own numbers. */
export const FIRST_GUESS: Record<Stage, Speed> = {
    listen: { workPerHour: 70, megabytesPerHour: 140, loadPerHour: 10, hours: 0 },
    // On Kick it is the same file as the sound, on Twitch one of its own.
    glance: { workPerHour: 12, megabytesPerHour: 60, loadPerHour: 5, hours: 0 },
    look: { workPerHour: 75, megabytesPerHour: 65, loadPerHour: 35, hours: 0 },
    // Only for a game that writes something for a moment (`ScreenZone.everySec`), here with a look every two seconds.
    read: { workPerHour: 60, megabytesPerHour: 650, loadPerHour: 23, hours: 0 },
    close: { workPerHour: 60, megabytesPerHour: 150, loadPerHour: 45, hours: 0 },
};

const plannedStageSchema = z.object({
    stage: z.enum(STAGES),
    title: z.string(),
    /** Seconds of the recording that are still to be read. */
    leftSec: z.number(),
    seconds: z.number(),
    megabytes: z.number(),
});
type PlannedStage = z.infer<typeof plannedStageSchema>;

export const measurePlanSchema = z.object({
    stages: z.array(plannedStageSchema),
    /** How long all of it takes, with the rests of --max-load. */
    seconds: z.number(),
    megabytes: z.number(),
    /** False while a stage has never run on this Mac, so its number is a guess. */
    measuredHere: z.boolean(),
});
export type MeasurePlan = z.infer<typeof measurePlanSchema>;

export function planOf({
    left,
    speeds,
    maxLoad,
}: {
    /** The seconds of the recording that each asked stage has not read yet. */
    left: ReadonlyMap<Stage, number>;
    speeds: Record<Stage, Speed>;
    maxLoad: number;
}): MeasurePlan {
    const stages = [...left]
        .filter(([, leftSec]) => leftSec > 0)
        .map(([stage, leftSec]): PlannedStage => {
            const hours = leftSec / 3600;
            const speed = speeds[stage];
            return {
                stage,
                title: STAGE_TITLES[stage],
                leftSec,
                seconds: Math.round(hours * (speed.workPerHour * (100 / maxLoad) + speed.loadPerHour)),
                megabytes: Math.round(hours * speed.megabytesPerHour),
            };
        });
    return {
        stages,
        seconds: stages.reduce((sum, item) => sum + item.seconds, 0),
        megabytes: stages.reduce((sum, item) => sum + item.megabytes, 0),
        measuredHere: stages.every(({ stage }) => speeds[stage].hours > 0),
    };
}

/** Under a minute nobody has to be asked. */
export const ASK_FROM_SEC = 60;

const minutes = (sec: number) =>
    sec < 90 ? `${Math.max(1, Math.round(sec / 10)) * 10} s` : `${Math.round(sec / 60)} min`;

/** "about 7 min and 300 MB to load". */
export function planSentence({ seconds, megabytes, measuredHere }: MeasurePlan): string {
    const data = megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${Math.ceil(megabytes / 10) * 10} MB`;
    return `about ${minutes(seconds)} and ${data} to load${measuredHere ? "" : ", a first guess for this Mac"}`;
}
