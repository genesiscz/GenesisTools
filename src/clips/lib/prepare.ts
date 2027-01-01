import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import { knownClip, movieGone, readClip } from "./clip";
import { decisionOf } from "./clip-decision";
import { isDiskFull } from "./disk-full";
import { RUN_STEP } from "./prepare/clip-steps";
import { Follower, now, type PrepareOptions, runOf } from "./prepare/follow";
import { chooseSeen } from "./prepare/look";
import {
    type ClipStep,
    isOpenStep,
    newSteps,
    type PreparedClip,
    type PreparedSource,
    type PrepareFile,
    type PrepareRun,
    prepareLockPath,
    readPrepareFile,
    STEP_NEEDS,
    STEPS_THAT_COUNT,
    type StepState,
    savePrepareFile,
} from "./prepare/state";
import { shareWindow, windowOfSource } from "./prepare/webcam";
import { missingWords } from "./prepare/words";

const { log } = logger.scoped("clips-prepare");

export const DEFAULT_COUNT = 5;

export interface PrepareRequest {
    /** A streamer's name or slug, a channel, a recording's address, a folder of downloaded clips, or `clip:<id>`. */
    source: string;
    /** 0 finds the moments and makes no clip. */
    count?: number;
    fromSec?: number;
    toSec?: number;
    /** Look at no more than this much of the recording, from its start or from `fromSec`. */
    maxMinutes?: number;
    /** False loads no chat in the background when none is saved. */
    chat?: boolean;
    /** Loads the chat first, which can take an hour, so that the moments are chosen with it. For runs that nobody waits for. */
    waitsForChat?: boolean;
}

function rangeOf({ fromSec, toSec, maxMinutes }: PrepareRequest): { fromSec: number | null; toSec: number | null } {
    const last = maxMinutes ? (fromSec ?? 0) + maxMinutes * 60 : null;
    const to = last === null ? (toSec ?? null) : Math.min(last, toSec ?? last);
    return { fromSec: fromSec ?? null, toSec: to };
}

/** The saved clips of the source, with the ones that are still missing chosen beside them. */
async function choose(
    source: PreparedSource,
    request: PrepareRequest,
    follow: Follower,
    { deps }: PrepareOptions
): Promise<PrepareFile> {
    const asked = { count: request.count ?? DEFAULT_COUNT, ...rangeOf(request) };
    const saved = readPrepareFile(source.id);

    if (saved && saved.asked.fromSec === asked.fromSec && saved.asked.toSec === asked.toSec) {
        if (saved.asked.count >= asked.count) {
            return saved;
        }
    }

    const moments = await follow.step("find", null, async ({ signal }) => {
        const found = await deps.moments({
            source,
            fromSec: asked.fromSec,
            toSec: asked.toSec,
            loadsChat: request.chat ?? true,
            signal,
        });

        if (source.kind === "recording") {
            await deps.curves(source.from, signal);
        }

        return found;
    });
    const known = saved?.clips ?? [];
    const inside = known.filter(
        ({ peakSec }) => peakSec >= (asked.fromSec ?? 0) && peakSec <= (asked.toSec ?? Number.POSITIVE_INFINITY)
    );
    const wanted = { count: Math.max(0, asked.count - inside.length), taken: known, have: inside.length };
    const { picks, note } =
        source.kind === "clip"
            ? { picks: moments, note: null }
            : await follow.step("choose", null, ({ signal }) =>
                  chooseSeen(moments, wanted, (moment) => deps.look(moment, source, signal))
              );
    const fresh = picks.map(
        ({ kind: _kind, ...moment }): PreparedClip => ({ ...moment, clipId: null, steps: newSteps() })
    );
    log.info({ source: source.id, moments: moments.length, picks: fresh.length, note }, "moments chosen");
    return savePrepareFile({
        version: 1,
        source,
        asked,
        startedAt: saved?.startedAt ?? now(),
        updatedAt: now(),
        note,
        clips: [...known, ...fresh].sort((a, b) => b.score - a.score),
    });
}

/** Why no step of a clip runs any more, or null. */
function closed({ clipId }: PreparedClip): string | null {
    if (!clipId) {
        return null;
    }

    const clip = knownClip(clipId);

    if (!clip) {
        return "The clip was deleted";
    }

    return movieGone(clip) ?? (decisionOf(clip)?.is === "dropped" ? "The clip was dropped" : null);
}

/**
 * First every clip is loaded and looked at, then every clip is laid out: what the clips of one recording show together
 * (where the webcam stands) helps the one in which it could not be seen.
 */
const PHASES: ReadonlyArray<readonly ClipStep[]> = [
    ["cut", "scan"],
    ["propose", "titles", "preview"],
    // Nobody waits for the head on the card, so every clip is ready before the first head is cut out.
    ["cutout"],
];

async function runClips(file: PrepareFile, follow: Follower, options: PrepareOptions): Promise<PrepareFile> {
    const looked = await runSteps(file, PHASES[0], follow, options);
    await shareWindow(looked, options.signal);
    return runSteps(await runSteps(looked, PHASES[1], follow, options), PHASES[2], follow, options);
}

/** A step runs only on what the steps before it made. */
const isBlocked = ({ steps }: PreparedClip, step: ClipStep) =>
    STEP_NEEDS[step].some((early) => isOpenStep(steps[early]));

async function runSteps(
    file: PrepareFile,
    steps: readonly ClipStep[],
    follow: Follower,
    options: PrepareOptions
): Promise<PrepareFile> {
    const { deps, signal } = options;
    let state = file;
    const keep = (index: number, step: ClipStep, change: StepState, clipId?: string) => {
        state = savePrepareFile({
            ...state,
            clips: state.clips.map((clip, at) =>
                at === index
                    ? { ...clip, clipId: clipId ?? clip.clipId, steps: { ...clip.steps, [step]: change } }
                    : clip
            ),
        });
        follow.saw(state);
    };

    for (const index of state.clips.keys()) {
        if (closed(state.clips[index])) {
            continue;
        }

        for (const step of steps) {
            const moment = state.clips[index];

            if (!isOpenStep(moment.steps[step]) || isBlocked(moment, step)) {
                continue;
            }

            const webcamBox = step === "scan" ? windowOfSource(state) : null;

            try {
                const answer = await follow.step(step, { index, id: moment.clipId }, (context) =>
                    RUN_STEP[step]({ moment, source: state.source, deps, context, webcamBox })
                );
                const { clipId, ...result } = answer;
                keep(index, step, { ...result, at: now() }, clipId);
            } catch (error) {
                signal.throwIfAborted();

                // Nothing is wrong with this clip, and the next one would find no room either: the whole run waits.
                if (isDiskFull(error)) {
                    throw error;
                }

                const message = error instanceof Error ? error.message : String(error);
                log.warn({ error, step, moment: moment.momentId }, "a step of a prepared clip failed");
                keep(index, step, { state: "failed", message, at: now() });
            }
        }

        follow.say({ clipId: state.clips[index].clipId });
    }

    return state;
}

/** One run at a time per source, in the window, in a terminal and in the daily task together. */
async function alone<T>(sourceId: string, work: () => Promise<T>): Promise<T> {
    const lock = prepareLockPath(sourceId);
    mkdirSync(dirname(lock), { recursive: true });

    try {
        return await withFileLock(lock, work, 0);
    } catch (error) {
        throw error instanceof LockTimeoutError ? new Error("These clips are being prepared right now") : error;
    }
}

function finish(follow: Follower, file: PrepareFile, failure: string | null = null): PrepareRun {
    const broken = file.clips
        .flatMap((clip) => STEPS_THAT_COUNT.map((step) => clip.steps[step]))
        .find((state) => state.state === "failed");
    const { clips, ready, failed, words } = runOf(file);
    const message = [file.note, failure, broken?.message ?? null].filter(Boolean).join(". ") || null;
    return follow.say({
        state: "finished",
        step: null,
        clipId: null,
        clip: null,
        clips,
        ready,
        failed,
        words,
        message,
    });
}

async function follow(
    source: string,
    options: PrepareOptions,
    work: (row: Follower) => Promise<PrepareRun>
): Promise<PrepareRun> {
    const row = new Follower(source, options);

    try {
        options.deps.requireApp();
        return await work(row);
    } catch (error) {
        const stopped = options.signal.aborted;
        const message = stopped
            ? "Stopped. Start it again to go on"
            : String(error instanceof Error ? error.message : error);
        row.say({ state: stopped ? "stopped" : "failed", message });
        throw error;
    }
}

/** A chat that cannot be loaded is no reason to stop: the sound and the clips of viewers choose then. */
async function chatFirst(source: PreparedSource, row: Follower, { deps, signal }: PrepareOptions): Promise<void> {
    try {
        await row.step("chat", null, (context) => deps.chat(source.from, context.signal));
    } catch (error) {
        signal.throwIfAborted();
        log.warn({ error, source: source.id }, "the chat was not loaded, so the moments are chosen without it");
    }
}

/** From a streamer, a recording or a folder of clips to drafts that a person only has to look at. */
export function prepareClips(request: PrepareRequest, options: PrepareOptions): Promise<PrepareRun> {
    return follow(request.source, options, async (row) => {
        const source = await row.step("resolve", null, ({ signal }) => options.deps.resolve(request.source, signal));
        row.say({ sourceId: source.id, title: source.title, streamer: source.streamer });

        if (request.waitsForChat && source.kind === "recording" && source.site !== "youtube") {
            await chatFirst(source, row, options);
        }

        return alone(source.id, async () => {
            const file = await choose(source, request, row, options);
            row.saw(file);
            return finish(row, await runClips(file, row, options));
        });
    });
}

/** A clip whose sound could not be transcribed stays as it is. When none could, the run failed and says why. */
async function transcribeMissing(
    saved: PrepareFile,
    row: Follower,
    options: PrepareOptions
): Promise<{ file: PrepareFile; failure: string | null }> {
    const waiting: StepState = { state: "waiting", message: null, at: null };
    const again = { scan: waiting, propose: waiting, titles: waiting, preview: waiting };
    const failures: string[] = [];
    let file = saved;
    let made = 0;
    row.saw(file);

    for (const [index, { clipId }] of saved.clips.entries()) {
        if (!clipId || !missingWords({ ...file, clips: [file.clips[index]] })) {
            continue;
        }

        try {
            await row.step("words", { index, id: clipId }, ({ signal }) =>
                options.deps.transcribe(readClip(clipId), signal)
            );
        } catch (error) {
            options.signal.throwIfAborted();
            log.warn({ error, clipId }, "a prepared clip was not transcribed");
            failures.push(error instanceof Error ? error.message : String(error));
            continue;
        }

        made += 1;
        file = savePrepareFile({
            ...file,
            clips: file.clips.map((clip, at) =>
                at === index ? { ...clip, steps: { ...clip.steps, ...again } } : clip
            ),
        });
    }

    if (made === 0 && failures.length > 0) {
        throw new Error(failures[0]);
    }

    return { file, failure: failures[0] ?? null };
}

/**
 * The words of every clip that has none, one after the other, and then what needs words. Only after a person said yes.
 */
export function prepareWords(sourceId: string, options: PrepareOptions): Promise<PrepareRun> {
    const saved = readPrepareFile(sourceId);

    if (!saved) {
        throw new Error(`Nothing is prepared under ${sourceId}`);
    }

    return follow(saved.source.from, options, (row) =>
        alone(sourceId, async () => {
            const { file, failure } = await transcribeMissing(readPrepareFile(sourceId) ?? saved, row, options);
            return finish(row, await runClips(file, row, options), failure);
        })
    );
}
