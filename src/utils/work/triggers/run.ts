/**
 * One pass over the armed triggers of the work store (spec 2026-12-09-WorkWaitsTriggers, P3). The kinds come through
 * `TriggerPort`; the run reads each due trigger, keeps its run state in `trigger_state`, and hands a firing to
 * `fire`, which writes it as one guarded `trigger-fired` change. A def on the item is the only armed fact, so a
 * second run at the same time finds it gone and fires nothing.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { Actor, ItemFields } from "../model/item";
import {
    DEFAULT_TRIGGER_SETTINGS,
    INTAKE_TRIGGER_ID,
    type PowerSource,
    TRIGGER_MINUTES,
    type TriggerCheckState,
    type TriggerDef,
    type TriggerKind,
    type TriggerPort,
    type TriggerRunReport,
    type TriggerSettings,
    type TriggerSkipReason,
} from "./types";

const log = logger.child({ component: "work:triggers" });

/** Who writes a firing: the dashboard prints "Connector work-triggers" (P3 decision 10). */
export const TRIGGER_ACTOR: Actor = {
    kind: "connector",
    harness: "work-triggers",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: null,
    repoRoot: null,
    branch: null,
    commitSha: null,
};

/** How long one observe may take before its signal aborts. */
export const OBSERVE_TIMEOUT_MS = 20_000;
/** The longest wait after failures. */
const MAX_BACKOFF_MINUTES = 60;

function minutesIn(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }

    return Math.max(TRIGGER_MINUTES.min, Math.min(TRIGGER_MINUTES.max, Math.trunc(value)));
}

/** The machine's trigger settings, each key falling back to DEFAULT_TRIGGER_SETTINGS. */
export function resolveTriggerSettings(raw: Partial<TriggerSettings> | undefined): TriggerSettings {
    return {
        everyMinutes: minutesIn(raw?.everyMinutes, DEFAULT_TRIGGER_SETTINGS.everyMinutes),
        onBattery: raw?.onBattery ?? DEFAULT_TRIGGER_SETTINGS.onBattery,
        batteryEveryMinutes: minutesIn(raw?.batteryEveryMinutes, DEFAULT_TRIGGER_SETTINGS.batteryEveryMinutes),
    };
}

/**
 * When a trigger is checked next. A kind that reads no network is checked on every run. A network kind waits its
 * interval (the battery one on battery with `slow`); a failure doubles it per failure, up to 60 minutes. null: do
 * not poll now (a network kind on battery with `skip`).
 */
export function nextCheckAt(input: {
    now: Date;
    settings: TriggerSettings;
    power: PowerSource;
    network: boolean;
    failures: number;
}): Date | null {
    const { now, settings, power, network, failures } = input;

    if (!network) {
        return now;
    }

    if (power === "battery" && settings.onBattery === "skip") {
        return null;
    }

    const interval =
        power === "battery" && settings.onBattery === "slow" ? settings.batteryEveryMinutes : settings.everyMinutes;
    const minutes = failures > 0 ? Math.min(interval * 2 ** failures, MAX_BACKOFF_MINUTES) : interval;
    return new Date(now.getTime() + minutes * 60_000);
}

interface ArmedItem {
    id: string;
    project: string;
    title: string;
    state: string;
    fields: string;
}

interface StateRow {
    item: string;
    trigger: string;
    snapshot: string | null;
    last_check_ts: string | null;
    next_check_ts: string | null;
    failures: number;
    last_error: string | null;
}

/** A trigger or a reminder of an item in these states waits until the item is reopened. */
export const CLOSED_STATES = new Set(["done", "dropped"]);

/** The items that hold at least one trigger; one of them when `item` names it. */
export function armedItems(
    db: Database,
    item?: string
): (ArmedItem & { defs: TriggerDef[]; integration: string | null })[] {
    const rows = db
        .query<ArmedItem, string[]>(
            `SELECT id, project, title, state, fields FROM items
             WHERE json_valid(fields) AND json_array_length(json_extract(fields, '$.triggers')) > 0${item !== undefined ? " AND id = ?" : ""}
             ORDER BY id`
        )
        .all(...(item !== undefined ? [item] : []));
    return rows.map((row) => {
        const fields = SafeJSON.parse(row.fields, { strict: true }) as ItemFields;
        // An origin key is "<integration>:<the source's id>", and only the intake writes an origin.
        const integration = fields.origin?.key.split(":")[0] ?? null;
        return { ...row, defs: fields.triggers ?? [], integration };
    });
}

/** The run state of every trigger, keyed "<item> <trigger>". */
export function triggerStates(db: Database): Map<string, StateRow> {
    const rows = db.query<StateRow, []>("SELECT * FROM trigger_state").all();
    return new Map(rows.map((row) => [`${row.item} ${row.trigger}`, row]));
}

export function checkStateOf(row: StateRow | undefined): TriggerCheckState {
    return {
        lastCheckTs: row?.last_check_ts ?? null,
        nextCheckTs: row?.next_check_ts ?? null,
        failures: row?.failures ?? 0,
        lastError: row?.last_error ?? null,
    };
}

function saveState(db: Database, row: StateRow): void {
    db.run(
        `INSERT INTO trigger_state (item, trigger, snapshot, last_check_ts, next_check_ts, failures, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item, trigger) DO UPDATE SET snapshot = excluded.snapshot, last_check_ts = excluded.last_check_ts,
             next_check_ts = excluded.next_check_ts, failures = excluded.failures, last_error = excluded.last_error`,
        [row.item, row.trigger, row.snapshot, row.last_check_ts, row.next_check_ts, row.failures, row.last_error]
    );
}

/** One observe under its own deadline; a throw is a retryable failure. */
async function observeOnce(input: {
    kind: TriggerKind;
    def: TriggerDef;
    previous: string | null;
    now: Date;
}): Promise<Awaited<ReturnType<TriggerKind["observe"]>>> {
    const signal = AbortSignal.timeout(OBSERVE_TIMEOUT_MS);

    try {
        return await input.kind.observe(input.def, input.previous, { now: input.now, signal });
    } catch (error) {
        log.debug({ err: error, kind: input.kind.id, target: input.def.target }, "work triggers: observe threw");
        return { ok: false, error: error instanceof Error ? error.message : String(error), retryable: true };
    }
}

export async function runTriggersOnce(input: {
    db: Database;
    port: TriggerPort;
    settings: TriggerSettings;
    now: Date;
    dryRun: boolean;
    force: boolean;
    item?: string;
    deadlineMs: number;
    /** An integration that is off does not end its items by itself. Without it every integration counts as on. */
    integrationOff?: (integration: string) => boolean;
    fire: (f: {
        item: string;
        trigger: string;
        event: string;
        text: string;
        url?: string;
    }) => Promise<"fired" | "gone" | "failed" | { held: string }>;
}): Promise<TriggerRunReport> {
    const { db, port, settings, now, dryRun, force } = input;
    const started = Date.now();
    const power = await port.power();
    const kinds = new Map(port.kinds().map((kind) => [kind.id, kind]));
    const states = triggerStates(db);
    const skipped = new Map<TriggerSkipReason, number>();
    const skip = (reason: TriggerSkipReason) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    const report: TriggerRunReport = {
        at: now.toISOString(),
        power,
        dryRun,
        checked: 0,
        fired: [],
        failed: [],
        skipped: [],
        reminded: [],
    };
    const armed = armedItems(db, input.item);
    const live = new Set<string>();

    for (const item of armed) {
        for (const def of item.defs) {
            const key = `${item.id} ${def.id}`;
            live.add(key);

            if (CLOSED_STATES.has(item.state)) {
                skip("closed-item");
                continue;
            }

            // Only the trigger that the intake armed: one that a person made stays theirs.
            const heldOff = () =>
                def.effect === "finish" &&
                def.id === INTAKE_TRIGGER_ID &&
                item.integration !== null &&
                input.integrationOff?.(item.integration) === true;

            if (heldOff()) {
                skip("integration-off");
                continue;
            }

            const kind = kinds.get(def.kind);
            const state = states.get(key);
            const due = force || !state?.next_check_ts || state.next_check_ts <= now.toISOString();

            if (kind === undefined && !due) {
                skip("not-due");
                continue;
            }

            if (kind === undefined) {
                const error = `no trigger kind ${def.kind}; the kinds are ${[...kinds.keys()].join(", ")}`;
                report.failed.push({ item: item.id, trigger: def.id, error });

                if (!dryRun) {
                    saveState(db, {
                        item: item.id,
                        trigger: def.id,
                        snapshot: state?.snapshot ?? null,
                        last_check_ts: now.toISOString(),
                        // A kind this door lacks does not come back by a retry: wait the longest back-off.
                        next_check_ts: new Date(now.getTime() + MAX_BACKOFF_MINUTES * 60_000).toISOString(),
                        failures: (state?.failures ?? 0) + 1,
                        last_error: error,
                    });
                }

                continue;
            }

            if (kind.network && power === "battery" && settings.onBattery === "skip") {
                skip("battery");
                continue;
            }

            if (!due) {
                skip("not-due");
                continue;
            }

            // The deadline bounds the end of the last observe, so an observe never starts that could run past it. A kind
            // that reads no network answers at once, so only a network kind needs the room of a whole observe.
            if (Date.now() - started + (kind.network ? OBSERVE_TIMEOUT_MS : 0) > input.deadlineMs) {
                skip("deadline");
                continue;
            }

            report.checked++;
            const seen = await observeOnce({ kind, def, previous: state?.snapshot ?? null, now });

            if (!seen.ok) {
                const failures = (state?.failures ?? 0) + 1;
                report.failed.push({ item: item.id, trigger: def.id, error: seen.error });

                if (!dryRun) {
                    const next = seen.retryable
                        ? nextCheckAt({ now, settings, power, network: kind.network, failures })
                        : null;
                    saveState(db, {
                        item: item.id,
                        trigger: def.id,
                        snapshot: state?.snapshot ?? null,
                        last_check_ts: now.toISOString(),
                        // A failure that a retry cannot fix waits for the longest back-off.
                        next_check_ts: (next ?? new Date(now.getTime() + MAX_BACKOFF_MINUTES * 60_000)).toISOString(),
                        failures,
                        last_error: seen.error,
                    });
                }

                continue;
            }

            if (seen.fired !== null) {
                // The owner can turn it off while the look is on its way. Nothing is saved, so a later run sees it again.
                if (heldOff()) {
                    skip("integration-off");
                    continue;
                }

                if (dryRun) {
                    report.fired.push({ item: item.id, trigger: def.id, text: seen.fired.text });
                    continue;
                }

                const outcome = await input
                    .fire({
                        item: item.id,
                        trigger: def.id,
                        event: seen.fired.event,
                        text: seen.fired.text,
                        ...(seen.fired.url !== undefined ? { url: seen.fired.url } : {}),
                    })
                    .catch((err: unknown) => {
                        log.debug({ err, item: item.id, trigger: def.id }, "work triggers: the firing threw");
                        return "failed" as const;
                    });

                if (typeof outcome === "object") {
                    // The old handoff log does not take this finish. A retry soon changes nothing, and the trigger stays.
                    const error = `the event happened, and the old handoff log does not take this finish: ${outcome.held}`;
                    report.failed.push({ item: item.id, trigger: def.id, error });
                    saveState(db, {
                        item: item.id,
                        trigger: def.id,
                        snapshot: state?.snapshot ?? null,
                        last_check_ts: now.toISOString(),
                        next_check_ts: new Date(now.getTime() + MAX_BACKOFF_MINUTES * 60_000).toISOString(),
                        failures: (state?.failures ?? 0) + 1,
                        last_error: error,
                    });
                    continue;
                }

                if (outcome === "failed") {
                    // The firing was not written: keep the snapshot it fired against, so the next run sees the
                    // same change again, and back off as for a failed read.
                    const failures = (state?.failures ?? 0) + 1;
                    const error = "the trigger fired but its change could not be written; a later run tries again";
                    report.failed.push({ item: item.id, trigger: def.id, error });
                    saveState(db, {
                        item: item.id,
                        trigger: def.id,
                        snapshot: state?.snapshot ?? null,
                        last_check_ts: now.toISOString(),
                        next_check_ts: (
                            nextCheckAt({ now, settings, power, network: kind.network, failures }) ??
                            new Date(now.getTime() + MAX_BACKOFF_MINUTES * 60_000)
                        ).toISOString(),
                        failures,
                        last_error: error,
                    });
                    continue;
                }

                if (outcome === "fired") {
                    report.fired.push({ item: item.id, trigger: def.id, text: seen.fired.text });
                }

                live.delete(key);
                db.run("DELETE FROM trigger_state WHERE item = ? AND trigger = ?", [item.id, def.id]);
                continue;
            }

            if (!dryRun) {
                saveState(db, {
                    item: item.id,
                    trigger: def.id,
                    snapshot: seen.snapshot,
                    last_check_ts: now.toISOString(),
                    next_check_ts:
                        nextCheckAt({ now, settings, power, network: kind.network, failures: 0 })?.toISOString() ??
                        null,
                    failures: 0,
                    last_error: null,
                });
            }
        }
    }

    // The run state of a trigger that left its item (fired, removed, or its item gone) goes with it.
    if (!dryRun && input.item === undefined) {
        for (const key of states.keys()) {
            if (!live.has(key)) {
                const row = states.get(key);
                db.run("DELETE FROM trigger_state WHERE item = ? AND trigger = ?", [
                    row?.item ?? "",
                    row?.trigger ?? "",
                ]);
            }
        }
    }

    report.skipped = [...skipped].map(([reason, count]) => ({ reason, count }));
    return report;
}
