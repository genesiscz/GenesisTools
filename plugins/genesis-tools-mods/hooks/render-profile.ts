import { METRICS_SPOOL_VERSION, type MetricDefinition, type SpoolEvent, spoolEvents } from "./metrics";
import { appendJsonl, type Host, logMod } from "./shared";

/**
 * Render timing of the mods (Martin, 2026-12-09: "the scrolling in cc lags quite a lot when a lot of diffs or scripts
 * are visible"). Each timed render hook adds its time and the time of each phase in it (the engine's own drawing,
 * `$.state` reads, the diff notes) to a window in memory. Every `WINDOW_MS` the window goes into the metrics spool:
 * one event per component and phase, its value the summed milliseconds, its context the count, p50, p95 and max.
 * A single render over `SLOW_MS` is also one event of its own, so a rare stall is not lost in a sum.
 *
 * Query: `tools metrics query mods mods.render --group-by component,phase`.
 */
export const RENDER_METRIC = "mods.render";
export const RENDER_DEFINITION: MetricDefinition = {
    v: METRICS_SPOOL_VERSION,
    define: {
        project: "mods",
        metric: RENDER_METRIC,
        unit: "ms",
        description: "Time a mods render hook took, by component and phase, summed per window or one slow render",
        dims: ["session", "component", "phase", "kind"],
        // About 260,000 events a day: a session's own renders matter for days, how long a part draws for years.
        keep: { days: 14, dims: ["component", "phase", "kind"], context: { count: "sum", max: "max" } },
    },
};

/**
 * Each window is one append through a shell (the engine has no in-process append), so a window of 10 s cost about
 * 1,500 shell starts in 22 minutes over 17 sessions (2026-12-09). A minute keeps it to one per session a minute.
 */
const WINDOW_MS = 60_000;
const SLOW_MS = 50;
/** The most samples a window keeps per component and phase for its percentiles. */
const SAMPLES = 2_000;
/** The most slow renders a window spools one by one, the slowest kept; the window's max still counts every one. */
const SLOW_KEPT = 20;

type Bucket = { count: number; total: number; max: number; samples: number[] };

let window = new Map<string, Bucket>();
let windowStart = Date.now();
let pendingSlow: SpoolEvent[] = [];
let sessionId = "";
let flushing: Promise<void> | undefined;

/**
 * Times one phase of a render: the engine's `next`, a state read, the diff notes. Phases may overlap. The phase starts
 * the work itself, so the time covers its synchronous part too.
 */
export type Phase = <T>(name: string, work: () => T | Promise<T>) => Promise<T>;

function add(component: string, phase: string, ms: number): void {
    const key = `${component}\u0000${phase}`;
    const bucket = window.get(key) ?? { count: 0, total: 0, max: 0, samples: [] };
    bucket.count += 1;
    bucket.total += ms;
    bucket.max = Math.max(bucket.max, ms);

    if (bucket.samples.length < SAMPLES) {
        bucket.samples.push(ms);
    }

    window.set(key, bucket);
}

function percentile(sorted: readonly number[], at: number): number {
    if (sorted.length === 0) {
        return 0;
    }

    return sorted[Math.min(sorted.length - 1, Math.floor(at * sorted.length))] as number;
}

/** The window as events, and a fresh window. */
export function takeWindow(now = Date.now()): SpoolEvent[] {
    const events: SpoolEvent[] = [];

    for (const [key, bucket] of window) {
        const [component = "", phase = ""] = key.split("\u0000");
        const sorted = [...bucket.samples].sort((a, b) => a - b);
        events.push({
            v: METRICS_SPOOL_VERSION,
            project: RENDER_DEFINITION.define.project,
            metric: RENDER_METRIC,
            at: now,
            value: Math.round(bucket.total),
            dims: { session: sessionId, component, phase, kind: "window" },
            context: {
                count: bucket.count,
                p50: percentile(sorted, 0.5),
                p95: percentile(sorted, 0.95),
                max: bucket.max,
                windowMs: now - windowStart,
            },
        });
    }

    events.push(...[...pendingSlow].sort((a, b) => b.value - a.value).slice(0, SLOW_KEPT));
    window = new Map();
    pendingSlow = [];
    windowStart = now;

    return events;
}

async function flush(host: Host): Promise<void> {
    const events = takeWindow();

    if (events.length === 0) {
        return;
    }

    try {
        sessionId ||= await host.sessionId();

        for (const event of events) {
            event.dims.session = sessionId;
        }

        const home = (await host.env("GENESIS_TOOLS_HOME")) ?? (await host.env("HOME"));

        if (!home) {
            return;
        }

        await spoolEvents({
            append: (to, record) => appendJsonl(host, to, record),
            report: ({ error, ...failure }) =>
                logMod(host, "render", { event: "metrics-failed", ...failure, error: String(error) }),
            home,
            definition: RENDER_DEFINITION,
            events,
            at: Date.now(),
        });
    } catch (error) {
        await logMod(host, "render", { event: "metrics-failed", error: String(error) }).catch(() => undefined);
    }
}

/**
 * Runs one render hook and times it and its phases. The window goes to the spool from the render that finds it older
 * than `WINDOW_MS`, never awaited by the render.
 */
export async function profiled<T>(host: Host, component: string, work: (phase: Phase) => Promise<T>): Promise<T> {
    const started = Date.now();
    const phase: Phase = async (name, work) => {
        const at = Date.now();

        try {
            return await work();
        } finally {
            add(component, name, Date.now() - at);
        }
    };

    try {
        return await work(phase);
    } finally {
        const now = Date.now();
        const ms = now - started;
        add(component, "total", ms);

        if (ms >= SLOW_MS) {
            pendingSlow.push({
                v: METRICS_SPOOL_VERSION,
                project: RENDER_DEFINITION.define.project,
                metric: RENDER_METRIC,
                at: now,
                value: ms,
                dims: { session: sessionId, component, phase: "total", kind: "slow" },
            });
        }

        if (now - windowStart >= WINDOW_MS && !flushing) {
            flushing = flush(host).finally(() => {
                flushing = undefined;
            });
        }
    }
}

/**
 * Counts one `host.redraw()` under the function that asked for it (the second frame of the stack), so the window
 * says which feature redraws every row of the transcript how often: the engine has no narrower redraw than all of
 * this plugin's `ui.render` hooks.
 */
export function noteRedraw(label?: string): void {
    if (label) {
        add("redraw", label, 0);
        return;
    }

    const frames = (new Error().stack ?? "")
        .split("\n")
        .slice(3, 6)
        .map((line) => line.trim());
    const caller = frames.join(" | ").slice(0, 300);
    add("redraw", caller, 0);
}

/** Forgets the window: a test starts clean. */
export function forgetRenderWindow(): void {
    window = new Map();
    pendingSlow = [];
    windowStart = Date.now();
}
