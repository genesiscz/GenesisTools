import { chunk } from "@genesiscz/utils/array";
import { listPrepareFiles, type MissingWords, type PrepareFile } from "../prepare/state";
import { missingTogether, missingWords, wordsQuestion } from "../prepare/words";
import { readRecording } from "../recording";
import { streamTitle } from "../stream-title";
import type { Ask } from "./areas/today/ask";
import { isOpen, type SavedJob } from "./job-store";
import type { JobQueue } from "./jobs";

/** Measured on this Mac: a clip takes 1 to 2 minutes from the cut to the preview. */
const CLIP_SEC = 100;
/** One yes to "prepare.words" takes a source and at most 200 more. */
const SOURCES_PER_QUESTION = 201;

const minutes = (clips: number) => Math.max(1, Math.round((clips * CLIP_SEC) / 60));
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function countOf({ params }: SavedJob): number {
    const { request } = params;
    const count = typeof request === "object" && request !== null && "count" in request ? request.count : 0;
    return typeof count === "number" ? count : 0;
}

/** Work of the night that he can have now: his click makes the job his, and no hour holds it any more. */
function makeNow(jobs: JobQueue): Ask[] {
    return jobs
        .saved()
        .filter((saved) => isOpen(saved) && saved.by.kind === "app" && saved.job.kind === "prepare")
        .flatMap((saved) => {
            const { id, target } = saved.job;
            const wait = jobs.waitOf(id);
            const count = countOf(saved);

            if (wait?.code !== "hours" && wait?.code !== "power") {
                return [];
            }

            const recording = target.vodId ? readRecording(target.vodId) : undefined;
            const what =
                count > 0
                    ? `${plural(count, "clip")} ${count === 1 ? "takes" : "take"} about ${plural(minutes(count), "minute")}.`
                    : "Its moments are not found yet.";
            return [
                {
                    key: `work:${id}`,
                    text: `"${streamTitle(recording?.title ?? saved.job.label)}" is here. ${what} ${wait.say}`,
                    costs: null,
                    answers: [{ label: "Make them now", method: "job.first", params: { jobId: id } }],
                    about: { ...(recording?.streamer ? { streamer: recording.streamer } : {}), vodId: target.vodId },
                },
            ];
        });
}

/** A transcription never starts by itself. One question for all clips of a stream together, when the last one is made. */
function writeWords(jobs: JobQueue): Ask[] {
    const asked = new Set(
        jobs
            .saved()
            .flatMap((saved) => (isOpen(saved) && typeof saved.params.words === "string" ? [saved.params.words] : []))
    );
    const files = listPrepareFiles();
    const inStreams = new Set(
        files.flatMap(({ source, clips }) => (source.kind === "clip" ? [] : clips.map(({ clipId }) => clipId)))
    );
    // A clip that was made ready alone has a file of its own too, and the question about its stream counts it already.
    const isAsked = ({ source, clips }: PrepareFile) =>
        source.kind === "clip" && clips.every(({ clipId }) => inStreams.has(clipId));
    const silent = files.flatMap((file) => {
        const isInWork = asked.has(file.source.id) || workOn(jobs, file.source.id) !== null;
        const missing = isAsked(file) || isInWork ? null : missingWords(file);
        return missing ? [{ source: file.source, missing }] : [];
    });
    const streams = silent.filter(({ source }) => source.kind !== "clip");
    // Clips that were made one by one would fill the page with the same question.
    const alone = silent.filter(({ source }) => source.kind === "clip");
    return [...streams.map((one) => [one]), ...chunk(alone, SOURCES_PER_QUESTION)].map(askForWords);
}

type Silent = { source: PrepareFile["source"]; missing: MissingWords };

function askForWords(all: Silent[]): Ask {
    const [{ source }, ...more] = all;
    const { id, title, streamer, kind } = source;
    const missing = missingTogether(all.map((one) => one.missing));
    const name = `"${streamTitle(title)}"`;
    const whose =
        kind === "clip"
            ? missing.clips === 1
                ? `The clip ${name}`
                : plural(missing.clips, "clip")
            : `${plural(missing.clips, "clip")} of ${name}`;
    const also = more.map((one) => one.source.id);
    const isOfOne = all.every((one) => one.source.streamer === streamer);
    return {
        key: `words:${[id, ...also].join("+")}`,
        text: `${whose} ${missing.clips === 1 ? "has" : "have"} no words, so no captions. Write down what is said?`,
        costs: wordsQuestion(missing),
        answers: [
            {
                label: "Write them down",
                method: "prepare.words",
                params: { sourceId: id, ...(also.length > 0 ? { also } : {}), confirmed: true },
            },
        ],
        about: { ...(streamer && isOfOne ? { streamer } : {}), ...(kind === "recording" ? { vodId: id } : {}) },
    };
}

/** What waits for him in the work of the app. The same questions stand on Today and in the panel "At work". */
export const workAsks = (jobs: JobQueue): Ask[] => [...makeNow(jobs), ...writeWords(jobs)];

/** What the queue does with one recording now, in one sentence; null when nothing is open. */
export function workOn(jobs: JobQueue, recordingId: string): string | null {
    const saved = jobs.saved().find((item) => isOpen(item) && item.job.target.vodId === recordingId);
    const wait = saved && jobs.waitOf(saved.job.id);
    return saved ? (wait?.say ?? saved.job.message ?? `${saved.job.label}.`) : null;
}
