import { existsSync, readFileSync } from "node:fs";
import { FileTailer } from "@genesiscz/utils/fs/file-tailer";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { classifyPid } from "@genesiscz/utils/process-identity";
import { appendLines, parseJsonLine } from "./ndjson-lines";

/**
 * The file in a meeting's folder that `listen` appends one event per line to, and `--subscribe-answers` follows. Its
 * decision lines (answered, skipped, split, reopened) are a projection of the decision journal, which alone writes
 * them (src/meetings/lib/decision-journal.ts); a round's own lines (round-start, round-end) are the round's.
 */
export const ANSWER_LOG_FILE = "questions.ndjson";

export type RoundEndReason = "done" | "stopped" | "aborted" | "budget";

export type AnswerEvent =
    | { event: "questions-rejected"; at: string; items: string[]; open: number }
    | { event: "round-ended"; at: string; reason: "questions rejected" | "done"; open: number }
    | { event: "round-start"; at: string; pid: number; open: number }
    | {
          event: "answered";
          at: string;
          item: string;
          about: string;
          fromSec: number;
          toSec: number;
          question: string;
          heard?: string;
          answer: string;
          comment?: string;
          /** Other questions the same answer settled. */
          settled: string[];
          /** The items (other than the question) whose status the answer changed: what it confirmed or rejected. */
          decided?: Array<{ item: string; status: string }>;
      }
    | { event: "skipped"; at: string; item: string }
    | { event: "split"; at: string; item: string; into: number }
    /** The listener went back: the item's answer is undone and it is asked again; `also`: the look-alikes it had settled. */
    | { event: "reopened"; at: string; item: string; also?: string[] }
    /** `open` is -1 when the subscriber reports a listener that ended without writing its round-end. */
    | { event: "round-end"; at: string; reason: RoundEndReason; asked: number; open: number };

export function appendAnswerEvent(path: string, event: AnswerEvent): void {
    appendAnswerEvents(path, [event]);
}

/** Several events in one append, so a reader that follows the file sees them together. */
export function appendAnswerEvents(path: string, events: AnswerEvent[]): void {
    appendLines(
        path,
        events.map((event) => SafeJSON.stringify(event, { jsonl: true }))
    );
}

function isAnswerEvent(value: unknown): value is AnswerEvent {
    return typeof value === "object" && value !== null && typeof (value as { event?: unknown }).event === "string";
}

export function readAnswerEvents(path: string): AnswerEvent[] {
    if (!existsSync(path)) {
        return [];
    }

    return Array.from(readLinesSync(path))
        .map((line) => parseJsonLine(line, path))
        .filter(isAnswerEvent);
}

/** The event ends the running round: its round-end, or a rejection that left no question open. */
function endsRound(event: AnswerEvent): boolean {
    return event.event === "round-end" || rejectionEndsRound(event);
}

function rejectionEndsRound(event: AnswerEvent): boolean {
    return event.event === "questions-rejected" && event.open === 0;
}

/** The events of the round still running (a round-start with nothing that ended it after it), or none. */
export function runningRound(events: AnswerEvent[]): AnswerEvent[] {
    for (let n = events.length - 1; n >= 0; n -= 1) {
        const event = events[n]!;

        if (endsRound(event)) {
            return [];
        }

        if (event.event === "round-start") {
            return events.slice(n);
        }
    }

    return [];
}

/** The pid a round recorded still runs `meetings listen`: a recycled pid is no listener. */
export function listenerAlive(pid: number): boolean {
    const { status } = classifyPid(pid, (command) => /\bmeetings\b/.test(command) && /\blisten\b/.test(command));
    return status === "live" || status === "unverified";
}

/** A round is running in this log: its round-start has no round-end yet and its listener still runs. */
export function roundRunning(path: string, alive: (pid: number) => boolean = listenerAlive): boolean {
    const start = runningRound(readAnswerEvents(path))[0];
    return start?.event === "round-start" && alive(start.pid);
}

/**
 * Prints each answer event as one JSON line while a person answers in `listen`, and resolves with the exit code:
 * 0 when a round ends (an aborted round-end when the listening process is gone without writing one), 2 on the
 * timeout with a stderr diagnostic. With follow, it stays subscribed across empty rounds until the deadline.
 * It first prints the round that is already running (`fromStart`: the whole file), so no answer is missed.
 */
export async function subscribeAnswers(options: {
    path: string;
    fromStart: boolean;
    timeoutMs: number;
    write: (line: string) => void;
    diagnostic?: (line: string) => void;
    alive?: (pid: number) => boolean;
    livenessMs?: number;
    /**
     * Stay up across rounds: a round's end (or a listener that died) waits for the next round, until a round ends with
     * the deadline. Without it the first round's end ends the subscription, and an agent that
     * subscribes again after each one misses an answer given in between (the window answers one question per round).
     */
    follow?: boolean;
    /** `--with-comments`: each answer line starts with `type: "answer"`, so a reader tells it from a comment line. */
    typed?: boolean;
}): Promise<number> {
    const alive = options.alive ?? listenerAlive;
    const snapshot = existsSync(options.path) ? readFileSync(options.path) : Buffer.alloc(0);
    const replayEnd = snapshot.lastIndexOf(10) + 1;
    const backlog = snapshot
        .subarray(0, replayEnd)
        .toString("utf8")
        .split("\n")
        .map((line) => parseJsonLine(line, options.path))
        .filter(isAnswerEvent);
    const running = runningRound(backlog);
    let roundPid = running[0]?.event === "round-start" ? running[0].pid : undefined;
    let asked = 0;

    const track = (event: AnswerEvent): void => {
        options.write(SafeJSON.stringify(options.typed ? { type: "answer", ...event } : event, { jsonl: true }));

        if (event.event === "round-start") {
            roundPid = event.pid;
            asked = 0;
        } else if (event.event === "answered" || event.event === "skipped") {
            asked += 1;
        } else if (event.event === "reopened") {
            asked = Math.max(0, asked - 1);
        }
    };

    // Replayed and live lines end a round the same way; a rejection that left nothing open also prints round-ended.
    const deliver = (event: AnswerEvent): boolean => {
        track(event);

        if (!endsRound(event)) {
            return false;
        }

        roundPid = undefined;

        if (rejectionEndsRound(event)) {
            track({ event: "round-ended", at: event.at, reason: "questions rejected", open: 0 });
        }

        return true;
    };

    for (const event of options.fromStart ? backlog : running) {
        deliver(event);
    }

    // Counted again from the replayed round only, so a replay of older rounds does not inflate it.
    asked = running.filter((event) => event.event === "answered" || event.event === "skipped").length;

    return await new Promise<number>((resolve) => {
        let done = false;
        const finish = (code: number): void => {
            if (done) {
                return;
            }

            done = true;
            tailer.stop();
            clearInterval(liveness);
            clearTimeout(deadline);
            resolve(code);
        };
        const tailer = new FileTailer<unknown>(
            options.path,
            {
                onLine: (entry) => {
                    // One read can hold lines past the round's end: a subscription that ended prints none of them.
                    if (done || !isAnswerEvent(entry)) {
                        return;
                    }

                    if (deliver(entry) && !options.follow) {
                        finish(0);
                    }
                },
            },
            { create: false, from: replayEnd }
        );
        // A listener killed without its exit handler (a closed terminal) writes no round-end.
        const liveness = setInterval(() => {
            if (roundPid === undefined || alive(roundPid)) {
                return;
            }

            tailer.flush();

            if (!done) {
                track({ event: "round-end", at: new Date().toISOString(), reason: "aborted", asked, open: -1 });
                roundPid = undefined;

                if (!options.follow) {
                    finish(0);
                }
            }
        }, options.livenessMs ?? 5000);
        const deadline = setTimeout(() => {
            // A line already on disk is read before the deadline is called: a slow file watch must not drop it.
            tailer.flush();

            if (done) {
                return;
            }

            (options.diagnostic ?? ((line) => process.stderr.write(`${line}\n`)))(
                "Answer subscription timeout: deadline reached while waiting for another round or answer."
            );
            finish(2);
        }, options.timeoutMs);
        tailer.start();
        tailer.flush();
    });
}
