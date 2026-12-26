import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { z } from "zod";

/** The engine's steps in the order they run. The text is shown as it is: a sentence part, no code word. */
export const ENGINE_STEPS = {
    read: "Reading the transcript and the facts of the call",
    sound: "Measuring the sound of the recording",
    voices: "Separating the voices",
    match: "Matching the voices to the people",
    write: "Writing the guesses",
} as const;
export type EngineStep = keyof typeof ENGINE_STEPS;
export const ENGINE_STEP_ORDER = Object.keys(ENGINE_STEPS) as EngineStep[];

export const ENGINE_JOB_STATES = ["waiting", "queued", "running", "done", "cancelled", "failed"] as const;
export type EngineJobState = (typeof ENGINE_JOB_STATES)[number];
export const ENGINE_JOB_TRIGGERS = ["recording-end", "project-set", "answers", "voices", "person", "agent"] as const;
export type EngineJobTrigger = (typeof ENGINE_JOB_TRIGGERS)[number];
/** Nobody asked for these runs by name, so they wait for power and follow the settings for what the engine does by itself. */
export const AUTOMATIC_TRIGGERS: ReadonlySet<EngineJobTrigger> = new Set([
    "recording-end",
    "project-set",
    "answers",
    "voices",
]);
/** These runs must cost nothing: only the rules about speakers, from the voices an earlier run kept, with no model. */
export const KEPT_VOICES_TRIGGERS: ReadonlySet<EngineJobTrigger> = new Set(["answers", "voices"]);
export const ENGINE_WAIT_CODES = [
    "answers",
    "voices",
    "recording",
    "battery",
    "transcript",
    "project",
    "other-job",
] as const;
export type EngineWaitCode = (typeof ENGINE_WAIT_CODES)[number];
/** These hold every meeting back. The others are a reason of one meeting, so another job can go on. */
export const WAITS_OF_ALL: ReadonlySet<EngineWaitCode> = new Set(["recording", "battery"]);

/** What each reason says to a person. `project` is reserved: a meeting without a project runs and says so in its notes. */
export const ENGINE_WAIT_TEXT: Record<EngineWaitCode, string> = {
    answers: "It waits until your answers stop for a minute, or until the round ends.",
    voices: "It waits until nobody has answered or corrected a voice for ten minutes.",
    recording: "It waits until the running recording ends.",
    battery: "It waits until the Mac is on power.",
    transcript: "It waits for the transcript of the meeting.",
    project: "It waits until the meeting has a project.",
    "other-job": "It waits until the job before it ends.",
};

/** The progress of a job that has to start from its first step. */
export const NOT_STARTED = { done: 0, total: ENGINE_STEP_ORDER.length, step: "Not started yet" };

const count = z.number().int().nonnegative();
export const engineJobSchema = z.object({
    id: z.string(),
    kind: z.literal("guess"),
    meeting: z.string(),
    project: z.string().optional(),
    trigger: z.enum(ENGINE_JOB_TRIGGERS),
    /** Why this meeting runs, as a sentence, when the trigger alone does not say it ("The voice of Alice got better …"). */
    reason: z.string().optional(),
    state: z.enum(ENGINE_JOB_STATES),
    waitsFor: z.object({ code: z.enum(ENGINE_WAIT_CODES), text: z.string() }).optional(),
    /** `done` steps of `total` are finished; `step` is the one that runs now, or what the job did last. */
    progress: z.object({ done: count, total: count, step: z.string() }),
    queuedAt: z.string(),
    /** One of many that somebody started and waits for none of: it runs only on power, and after every other job. */
    onPower: z.boolean().optional(),
    /** An automatic run starts no earlier: each new answer about a speaker moves it (ADR 0119). */
    quietUntil: z.string().optional(),
    startedAt: z.string().optional(),
    /** How often the service died during the run. Once is repeated; a job that takes the service with it is not. */
    cutOff: count.optional(),
    endedAt: z.string().optional(),
    result: z
        .object({
            guesses: count,
            questions: count,
            mode: z.string(),
            /** The word witness that ran beside the voices; `off` when none did. */
            words: z.string(),
            /** What was missing and what that cost, in sentences ("No people are seated, so the names come from who may be in the call."). */
            notes: z.array(z.string()),
        })
        .optional(),
    error: z.string().optional(),
    /** The model calls the run made, as receipt ids. */
    calls: z.array(z.string()).optional(),
});
export type EngineJob = z.output<typeof engineJobSchema>;

export const engineJobLineSchema = z.object({
    /** 1 for the first line of a job; `jobs.log { after }` answers the lines behind that number. */
    n: z.number().int().positive(),
    at: z.string(),
    text: z.string(),
});
export type EngineJobLine = z.output<typeof engineJobLineSchema>;

const ACTIVE: ReadonlySet<EngineJobState> = new Set(["waiting", "queued", "running"]);

export function isActive(job: Pick<EngineJob, "state">): boolean {
    return ACTIVE.has(job.state);
}

/** How long the job still waits for one more answer. A run that somebody asked for does not wait. */
export function quietMs(job: Pick<EngineJob, "trigger" | "quietUntil">, now: Date): number {
    return job.quietUntil && AUTOMATIC_TRIGGERS.has(job.trigger)
        ? Math.max(0, Date.parse(job.quietUntil) - now.getTime())
        : 0;
}

export function followCommand(job: Pick<EngineJob, "id">): string {
    return toolCommand("meetings jobs follow", job.id);
}

/** Where the job stands, as one sentence for a person. */
export function describeJob(job: EngineJob): string {
    switch (job.state) {
        case "waiting":
        case "queued":
            return job.waitsFor?.text ?? "It starts soon.";
        case "running":
            return `Step ${Math.min(job.progress.done + 1, job.progress.total)} of ${job.progress.total}: ${job.progress.step}.`;
        case "done": {
            const { guesses, questions } = job.result ?? { guesses: 0, questions: 0 };
            return `Done: ${guesses} new ${guesses === 1 ? "guess" : "guesses"} and ${questions} new ${questions === 1 ? "question" : "questions"}.`;
        }
        case "cancelled":
            return job.error ?? "Cancelled.";
        case "failed":
            return `Failed: ${job.error ?? "no reason was saved."}`;
    }
}

/** Why an active job will run, in the words of its trigger. */
function comingText({ trigger, reason }: EngineJob): string {
    if (reason) {
        return `${reason} The engine will guess again here.`;
    }

    return trigger === "answers"
        ? "The engine will guess again with the new answers."
        : "The engine has yet to work on this meeting.";
}

/** The one line a command prints while a job of its meeting is active. */
export function jobLine(job: EngineJob): string {
    const now = job.state === "running" ? "The engine still works on this meeting." : comingText(job);
    return `${now} ${describeJob(job)} Follow it: ${followCommand(job)}`;
}
