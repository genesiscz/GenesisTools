import { readFileSync } from "node:fs";
import type { ProcessMark } from "@genesiscz/utils/bun/process-mark";
import { describeProcessMark, findProcessMark } from "@genesiscz/utils/bun/process-marks";
import { SafeJSON } from "@genesiscz/utils/json";

/** What one macOS crash report (`.ips`) says about the process that died. */
export interface CrashFacts {
    process: string;
    pid: number;
    launchedAt: string;
    crashedAt: string;
    signal: string | null;
    /** `KERN_MEMORY_ERROR at 0x…`, or the abort message. */
    detail: string | null;
    /** The functions of the crashed thread with a name, the innermost first, without the signal's own frames. */
    frames: string[];
    parent: string | null;
    /** The app whose process group it belonged to (`com.t3tools.t3code`). */
    app: string | null;
}

const SIGNAL_FRAMES = new Set(["__pthread_kill", "pthread_kill", "raise", "abort", "_sigtramp", "__abort"]);
const SHOWN_FRAMES = 6;

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

/** `2026-12-27 01:07:26.9365 +0100` as an ISO time. */
function isoTime(value: unknown): string | null {
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)? ([+-]\d{2})(\d{2})$/.exec(text(value) ?? "");
    const date = match
        ? new Date(`${match[1]}T${match[2]}${(match[3] ?? "").slice(0, 4)}${match[4]}:${match[5]}`)
        : null;
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

/** The facts of an `.ips` file: its first line is a JSON header, the rest one JSON body. Null when it is no crash. */
export function parseCrashReport(ips: string): CrashFacts | null {
    let body: Record<string, unknown>;

    try {
        body = record(SafeJSON.parse(ips.slice(ips.indexOf("\n") + 1), { strict: true }));
    } catch {
        return null;
    }

    const launchedAt = isoTime(body.procLaunch);
    const crashedAt = isoTime(body.captureTime);

    if (typeof body.pid !== "number" || !launchedAt || !crashedAt) {
        return null;
    }

    const exception = record(body.exception);
    const thread = Array.isArray(body.threads) ? record(body.threads[Number(body.faultingThread ?? 0)]) : {};
    const frames = (Array.isArray(thread.frames) ? thread.frames : [])
        .map((frame) => text(record(frame).symbol))
        .filter((symbol): symbol is string => symbol !== null && !SIGNAL_FRAMES.has(symbol))
        // An inlined call repeats its function's name.
        .filter((symbol, index, all) => symbol !== all[index - 1]);

    return {
        process: text(body.procName) ?? "unknown",
        pid: body.pid,
        launchedAt,
        crashedAt,
        signal: text(exception.signal),
        detail: text(exception.subtype) ?? text(record(body.termination).indicator),
        frames: frames.slice(0, SHOWN_FRAMES),
        parent: text(body.parentProc),
        app: text(body.coalitionName),
    };
}

export interface IdentifiedCrash {
    facts: CrashFacts | null;
    /** What the process ran, from the line it wrote at its start; null for a program that writes none. */
    run: ProcessMark | null;
    summary: string;
}

/** One sentence for a report: the signal, where in the code, and which script of which session died. */
export function identifyCrash(path: string, options: { marksDir?: string } = {}): IdentifiedCrash {
    const facts = parseCrashReport(readFileSync(path, "utf8"));

    if (!facts) {
        return { facts: null, run: null, summary: "the report has no process facts" };
    }

    const run = findProcessMark({
        pid: facts.pid,
        from: new Date(facts.launchedAt),
        to: new Date(facts.crashedAt),
        dir: options.marksDir,
    });
    const where = facts.frames.length > 0 ? ` in ${facts.frames.slice(0, 3).join(" < ")}` : "";
    const lived = Math.max(0, Math.round((Date.parse(facts.crashedAt) - Date.parse(facts.launchedAt)) / 1000));
    const ran = run
        ? `ran ${describeProcessMark(run)}`
        : `pid ${facts.pid}, started by ${facts.parent ?? "an unknown process"}${facts.app ? ` under ${facts.app}` : ""}; it wrote no start line`;

    return { facts, run, summary: `${facts.signal ?? facts.detail ?? "ended"}${where} after ${lived} s; ${ran}` };
}
