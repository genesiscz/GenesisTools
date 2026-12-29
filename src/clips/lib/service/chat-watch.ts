import { existsSync } from "node:fs";
import { activityPath } from "../activity";
import { readCandidates } from "../candidates";
import { type ChatRange, onceRated } from "../chat-load";
import type { Actor } from "../decision";
import { isStaleChat } from "../recording";
import { streamTitle } from "../stream-title";
import type { JobQueue } from "./jobs";
import type { Changed } from "./protocol";

/**
 * Loads a missing chat as a job of its own, because it takes an hour on Kick and nobody waits for it. It holds up no
 * other job, it stands in "At work", and "Stop all" ends it as everything else.
 */
export function addChat(jobs: JobQueue, vodId: string, by: Actor, range?: ChatRange): void {
    const vod = readCandidates(vodId)?.vod;

    if (!vod?.chat || (existsSync(vod.chat) && !isStaleChat(vod, vod.chat))) {
        return;
    }

    const { url, fromSec, toSec } = range ?? { url: vod.url };
    jobs.add({
        kind: "recording.chat",
        label: `The chat of ${streamTitle(vod.title)}`,
        target: { vodId, url },
        params: { url, fromSec, toSec },
        idle: true,
        by,
    });
}

/** Tells the window when the moments are rated with a chat that a command or the clock loads in a program of its own. */
export function followChat(vodId: string, changed: (change: Changed) => void): void {
    const vod = readCandidates(vodId)?.vod;

    if (vod?.chat && (!existsSync(vod.chat) || isStaleChat(vod, vod.chat))) {
        onceRated(vod.chat, activityPath(vodId), () => changed({ what: "recording", id: vodId }));
    }
}
