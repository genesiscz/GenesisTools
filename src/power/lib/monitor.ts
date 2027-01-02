import { abortableSleep, withTimeout } from "@genesiscz/utils/async";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    describeEvent,
    diffSnapshots,
    type PowerEvent,
    type PowerStore,
    policyThresholds,
    recordPowerEvent,
    recordPowerSample,
} from "@genesiscz/utils/power";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import pc from "picocolors";
import { readSignals } from "./context";
import { clockSeconds, statusLine } from "./format";

const { log, out } = logger.scoped("power");

export interface MonitorOptions {
    store: PowerStore;
    everyMs: number;
    /** Stop after this long; null runs until Ctrl-C. */
    forMs: number | null;
    record: boolean;
    json: boolean;
    /** The reading of each tick; tests pass a fake. Default: every signal, bounded by `READ_DEADLINE_MS`. */
    readSignals?: () => Promise<PowerSnapshot>;
}

function printTick(snapshot: PowerSnapshot, json: boolean): void {
    if (json) {
        out.print(`${SafeJSON.stringify({ type: "tick", at: snapshot.at, signals: snapshot.signals })}\n`);
        return;
    }

    out.println(statusLine(snapshot));
}

function printEvent(event: PowerEvent, json: boolean): void {
    const sentence = describeEvent(event);
    if (json) {
        out.print(`${SafeJSON.stringify({ type: "event", ...event, sentence })}\n`);
        return;
    }

    out.println(pc.cyan(`${clockSeconds(event.at)} event: ${sentence}`));
}

/** What `readOnce` answers when the monitor's duration ended before the read did: no tick, the loop just ends. */
const ENDED = "ended" as const;

/**
 * Reads one snapshot, or null when the read failed (said on stderr and in the day log). With a monitor deadline the
 * read is bounded by the time left, and `ENDED` says the duration ran out first.
 */
async function readOnce(input: {
    json: boolean;
    deadline: number | null;
    read: () => Promise<PowerSnapshot>;
}): Promise<PowerSnapshot | null | typeof ENDED> {
    const left = input.deadline === null ? null : input.deadline - Date.now();
    if (left !== null && left <= 0) {
        return ENDED;
    }

    const ended = new Error("the monitor duration ended");
    try {
        return left === null ? await input.read() : await withTimeout(input.read(), left, ended);
    } catch (err) {
        if (err === ended) {
            return ENDED;
        }

        log.warn({ err }, "power: monitor read failed");
        if (!input.json) {
            out.printlnErr(pc.yellow(`${clockSeconds(Date.now())} the power read failed: ${String(err)}`));
        }

        return null;
    }
}

/**
 * One status line per tick and one event line per transition. The reads run one after another, so two are never in
 * flight; each is bounded by `READ_DEADLINE_MS`. Ctrl-C ends the loop through `withInterrupt`.
 */
export async function runMonitor(options: MonitorOptions): Promise<{ ticks: number; events: number }> {
    const thresholds = policyThresholds(options.store.read().policy);
    const deadline = options.forMs === null ? null : Date.now() + options.forMs;
    log.debug(
        { everyMs: options.everyMs, forMs: options.forMs, record: options.record, thresholds },
        "power: monitor started"
    );
    let ticks = 0;
    let events = 0;
    await withInterrupt(async (signal) => {
        let prev: PowerSnapshot | null = null;
        while (!signal.aborted) {
            const snapshot = await readOnce({
                json: options.json,
                deadline,
                read: options.readSignals ?? (() => readSignals()),
            });
            if (snapshot === ENDED) {
                break;
            }

            if (snapshot) {
                ticks++;
                printTick(snapshot, options.json);
                const changes = prev ? diffSnapshots(prev, snapshot, thresholds) : [];
                for (const change of changes) {
                    printEvent(change, options.json);
                    if (options.record) {
                        recordPowerEvent(change);
                    }
                }

                events += changes.length;
                if (options.record) {
                    recordPowerSample(snapshot, "monitor");
                }

                prev = snapshot;
            }

            const remaining = deadline === null ? options.everyMs : deadline - Date.now();
            if (remaining <= 0) {
                break;
            }

            try {
                await abortableSleep(Math.min(options.everyMs, remaining), signal);
            } catch (err) {
                log.debug({ err }, "power: monitor wait ended by Ctrl-C");
                break;
            }

            if (deadline !== null && Date.now() >= deadline) {
                break;
            }
        }
    });
    log.debug({ ticks, events }, "power: monitor stopped");
    return { ticks, events };
}
