import { z } from "zod";
import type { Auto } from "./auto";
import type { Recording } from "./recording";

/** What happens by itself when a stream ends. It never goes further than a draft. */
export const AFTER_STREAM = ["nothing", "find", "prepare"] as const;
export type AfterStream = (typeof AFTER_STREAM)[number];

/** The key "watch" of streamers/<slug>.json: the menu "When a stream ends". Without the key nobody looks for his streams. */
export const watchSchema = z.object({
    /** nothing: a new recording is only listed on Today. find: its moments too. prepare: and so many clips. */
    after: z.enum(AFTER_STREAM).default("nothing"),
    /** It stays when he switches the watch off and on again. */
    count: z.number().int().min(1).max(20).default(5),
    /** Recordings from before he was watched stay out, except the newest one. */
    since: z.string().nullable().default(null),
});
export type Watch = z.infer<typeof watchSchema>;

const SHORTEST_SEC = 600;

export interface RecordingPlan {
    does: AfterStream;
    /** So many clips; 0 when it makes none. */
    count: number;
    why: string;
}

/** What the app does with one recording by itself, and why not more. Today asks the same function, so nothing is saved. */
export function planRecording(input: {
    recording: Pick<Recording, "access" | "live" | "durationSec" | "startedAt" | "goneAt">;
    watch: Watch;
    /** The newest one counts also when it is older than the watch. */
    isNewest: boolean;
    /** The streamer said no to clips. */
    isForbidden: boolean;
    /** So many clips of him wait for a decision. */
    waiting: number;
    auto: Pick<Auto, "waiting">;
}): RecordingPlan {
    const { recording, watch, auto, waiting } = input;
    const only = (does: AfterStream, why: string) => ({ does, count: 0, why });

    if (recording.goneAt) {
        return only("nothing", "The site took it away.");
    }

    if (input.isForbidden) {
        return only("nothing", "This streamer does not want clips.");
    }

    if (recording.access === "subscribers") {
        return only("nothing", "It is only for subscribers, so it is left alone.");
    }

    if (recording.live) {
        return only("nothing", "The stream still runs.");
    }

    if ((recording.durationSec ?? 0) < SHORTEST_SEC) {
        return only("nothing", "It is shorter than 10 minutes.");
    }

    if (!input.isNewest && watch.since !== null && (recording.startedAt ?? "") < watch.since) {
        return only("nothing", "It is older than your wish.");
    }

    if (watch.after === "nothing") {
        return only("nothing", "You chose that nothing happens by itself.");
    }

    if (watch.after === "prepare" && waiting >= auto.waiting) {
        return only("find", `${waiting} clips of this streamer wait for a look, so only the moments are found.`);
    }

    return watch.after === "prepare"
        ? {
              does: "prepare",
              count: watch.count,
              why: `You chose ${watch.count} ${watch.count === 1 ? "clip" : "clips"} of each stream.`,
          }
        : only("find", "You chose that the moments are found.");
}
