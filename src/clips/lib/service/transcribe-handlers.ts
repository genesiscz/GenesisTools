import { formatDuration } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import type { Actor } from "../decision";
import { loadSettings } from "../prepare/settings";
import { noTrack, savedTrack } from "../reader/recording-track";
import { type OpenSound, transcribeRecording, YOUTUBE_NOT_YET } from "../reader/recording-transcribe";
import { type KnownVod, knownVod } from "../recording-words";
import { wholeStreamWords } from "../settings";
import { SOURCE_SITES } from "../sites";
import type { HandlerContext } from "./handlers";
import { streamName } from "./job-names";
import { keyOf } from "./job-rules";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS, type Job } from "./protocol";

const { log } = logger.scoped("clips-service");
const jobParams = z.object({ vodId: z.string() });
const KIND = "recording.transcribe";

/** The words that are on this Mac already. When nothing knows the site, it has none. */
function savedWords(vod: KnownVod) {
    const site = SOURCE_SITES.find((known) => known === vod.site);
    return site ? savedTrack({ ...vod, site, startedAt: null }) : null;
}

/** This Mac can write them down, and it takes this long. */
const ASKS = (workSec: number) =>
    `This Mac can write down what he says, for free, in about ${formatDuration(workSec, "s", "hms")}.`;

function jobRequest(vodId: string, by: Actor, shown: string) {
    return {
        kind: KIND,
        key: keyOf({ kind: KIND, target: { vodId } }),
        label: `Writing down what he says in ${streamName(vodId)}`,
        target: { vodId },
        params: { vodId },
        by,
        yes: { to: "transcribe" as const, shown, at: new Date().toISOString() },
    } as const;
}

/**
 * With the setting "By itself": a job of the app for a recording without words that he opened or that was prepared. One
 * recording gets one such job; one that he stopped or that failed is not tried again by itself. The limits of the night and
 * of the battery hold for it, as for all own work of the app.
 */
export async function transcribeByItself(jobs: JobQueue, vodId: string): Promise<Job | null> {
    if ((await wholeStreamWords()) !== "by-itself") {
        return null;
    }

    const vod = knownVod(vodId);

    if (!vod || vod.site === "youtube" || savedWords(vod)) {
        return null;
    }

    const had = jobs.saved().some(({ job }) => job.kind === KIND && job.target.vodId === vodId);

    if (had) {
        return null;
    }

    const by: Actor = { kind: "app", name: "words by itself", session: null };
    return jobs.add(jobRequest(vodId, by, ASKS(noTrack(vod).workSec)));
}

/** The same, where the caller has other work that a failure here must not break. */
export async function transcribeByItselfQuietly(jobs: JobQueue, vodId: string): Promise<void> {
    await transcribeByItself(jobs, vodId).catch((error) => {
        log.warn({ error, vodId }, "the words of a recording were not asked for by themselves");
    });
}

/** The method behind "Read this stream" on the page of a recording without words. */
export function transcribeHandlers({
    jobs,
    changed,
    open,
    transcribe,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    open: OpenSound;
    transcribe: (args: string[], signal: AbortSignal) => Promise<{ success: boolean; stderr: string }>;
}) {
    const vodOf = (vodId: string): KnownVod => {
        const vod = knownVod(vodId);

        if (!vod) {
            throw new RpcError(CLIPS_ERRORS.notFound, `No recording ${vodId}: open it first`);
        }

        return vod;
    };
    jobs.handle(KIND, jobParams, async ({ vodId }, { signal, progress }) => {
        const vod = vodOf(vodId);

        if (!savedWords(vod)) {
            await transcribeRecording({
                vod,
                open,
                transcribe,
                load: await loadSettings(),
                signal,
                progress,
            });
        }

        changed({ what: "recording", id: vodId });
        return { vodId };
    });
    return {
        "recording.transcribe": ({ vodId, confirmed }: { vodId: string; confirmed?: true }, { by }: HandlerContext) => {
            const vod = vodOf(vodId);

            if (savedWords(vod)) {
                return { status: "present" as const };
            }

            if (vod.site === "youtube") {
                throw new RpcError(CLIPS_ERRORS.refused, YOUTUBE_NOT_YET);
            }

            const { soundSec, workSec } = noTrack(vod);

            if (!confirmed) {
                return { status: "confirm" as const, soundSec, workSec, say: ASKS(workSec) };
            }

            const request = jobRequest(vodId, by(), ASKS(workSec));
            jobs.letGo(request.key);
            return { status: "started" as const, job: jobs.add(request) };
        },
    };
}
