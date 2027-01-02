import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";
import type { Dims, DimValue, MetricCheckpointInput, MetricKeep, StoredEvent } from "./types";

/**
 * The one check between a dim name and SQL text: the query builder writes a dim name into a JSON path and an index
 * name, so every door (ingest, define, query, events) passes each name through `assertDimName`. Values are always
 * bound parameters and never reach this check.
 */
const DIM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/** A project or metric name: bound as a parameter, but kept short and printable for the CLI. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** The largest context kept with one event, as JSON text. */
export const MAX_CONTEXT_CHARS = 16_384;

export class MetricsInputError extends Error {}

export function isDimName(name: string): boolean {
    return DIM_NAME.test(name);
}

export function assertDimName(name: string): string {
    if (!isDimName(name)) {
        throw new MetricsInputError(
            `dim name ${SafeJSON.stringify(name)} is not a letter followed by up to 39 letters, digits or underscores`
        );
    }

    return name;
}

/** A project, metric or checkpoint name, as `NAME` allows it. */
export function assertMetricsName(kind: "project" | "metric" | "checkpoint", name: string): string {
    if (!NAME.test(name)) {
        throw new MetricsInputError(
            `${kind} name ${SafeJSON.stringify(name)} must start with a letter or digit and use only letters, digits, ".", "_", ":" or "-" (100 at most)`
        );
    }

    return name;
}

function isDimValue(value: unknown): value is DimValue {
    return (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
    );
}

function atOf(raw: unknown, now: number): number | undefined {
    if (raw === undefined) {
        return now;
    }

    if (typeof raw === "number") {
        return Number.isFinite(raw) ? Math.round(raw) : undefined;
    }

    if (typeof raw === "string") {
        const parsed = Date.parse(raw);
        return Number.isNaN(parsed) ? undefined : parsed;
    }

    return undefined;
}

export type EventCheck = { ok: true; event: StoredEvent } | { ok: false; reason: string };

/** An untrusted event (a spool line, an `ingest` element) as the store takes it, or why it is refused. */
export function checkEvent(raw: unknown, now: number): EventCheck {
    if (!isObject(raw)) {
        return { ok: false, reason: "an event is a JSON object" };
    }

    const { project, metric, value } = raw;

    if (typeof project !== "string" || typeof metric !== "string") {
        return { ok: false, reason: "project and metric are strings" };
    }

    if (!NAME.test(project) || !NAME.test(metric)) {
        return { ok: false, reason: `project or metric name not allowed: ${project} / ${metric}` };
    }

    if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, reason: "value is a finite number" };
    }

    const at = atOf(raw.at, now);

    if (at === undefined) {
        return { ok: false, reason: "at is epoch ms or an ISO time" };
    }

    const dims: Dims = {};

    if (raw.dims !== undefined && raw.dims !== null) {
        if (!isObject(raw.dims)) {
            return { ok: false, reason: "dims is an object" };
        }

        for (const [name, dim] of Object.entries(raw.dims)) {
            if (!isDimName(name)) {
                return { ok: false, reason: `dim name not allowed: ${name}` };
            }

            if (dim === undefined) {
                continue;
            }

            if (!isDimValue(dim)) {
                return { ok: false, reason: `dim ${name} is a string, number, boolean or null` };
            }

            dims[name] = dim;
        }
    }

    const event: StoredEvent = { project, metric, at, value, dims };

    if (raw.context !== undefined) {
        const text = SafeJSON.stringify(raw.context, { strict: true });

        if (text.length > MAX_CONTEXT_CHARS) {
            return {
                ok: false,
                reason: `context is ${text.length} characters of JSON, more than ${MAX_CONTEXT_CHARS}`,
            };
        }

        event.context = raw.context;
        event.contextJson = text;
    }

    return { ok: true, event };
}

/** The longest a rule keeps single events: ten years. */
export const MAX_KEEP_DAYS = 3_650;
const MAX_KEEP_NAMES = 32;

export type KeepCheck = { ok: true; keep: MetricKeep } | { ok: false; reason: string };

/** An untrusted keep rule (a spool line, a `define` call, the stored text) as the store takes it. */
export function checkKeep(raw: unknown): KeepCheck {
    if (!isObject(raw)) {
        return { ok: false, reason: "keep is a JSON object" };
    }

    const { days, dims, context } = raw;

    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_KEEP_DAYS) {
        return { ok: false, reason: `keep days is a whole number from 1 to ${MAX_KEEP_DAYS}` };
    }

    if (!Array.isArray(dims) || dims.length > MAX_KEEP_NAMES) {
        return { ok: false, reason: `keep dims is a list of at most ${MAX_KEEP_NAMES} dim names` };
    }

    const names: string[] = [];

    for (const dim of dims) {
        if (typeof dim !== "string" || !isDimName(dim)) {
            return { ok: false, reason: `keep dim name not allowed: ${String(dim)}` };
        }

        names.push(dim);
    }

    const keep: MetricKeep = { days, dims: [...new Set(names)].sort() };

    if (context === undefined) {
        return { ok: true, keep };
    }

    if (!isObject(context) || Object.keys(context).length > MAX_KEEP_NAMES) {
        return { ok: false, reason: `keep context is an object of at most ${MAX_KEEP_NAMES} names` };
    }

    const kept: Record<string, "sum" | "max"> = {};

    for (const [name, how] of Object.entries(context)) {
        if (!isDimName(name) || (how !== "sum" && how !== "max")) {
            return { ok: false, reason: `keep context ${name} is not a name with "sum" or "max"` };
        }

        kept[name] = how;
    }

    return { ok: true, keep: { ...keep, context: kept } };
}

/** The largest text of a checkpoint's `commit`, `repo` or `note`. */
const MAX_CHECKPOINT_TEXT = 2_000;

export type CheckpointCheck =
    | { ok: true; checkpoint: Omit<MetricCheckpointInput, "at"> & { at?: number }; dataJson?: string }
    | { ok: false; reason: string };

/**
 * An untrusted checkpoint (a spool line, an RPC call, the CLI) as the store takes it, or why it is refused. `at` stays
 * absent when not given: the store then keeps an existing checkpoint's time, or takes `now` for a new one.
 */
export function checkCheckpoint(raw: unknown, now: number): CheckpointCheck {
    if (!isObject(raw)) {
        return { ok: false, reason: "a checkpoint is a JSON object" };
    }

    const { project, name } = raw;

    if (typeof project !== "string" || typeof name !== "string") {
        return { ok: false, reason: "project and name are strings" };
    }

    if (!NAME.test(project) || !NAME.test(name)) {
        return { ok: false, reason: `project or checkpoint name not allowed: ${project} / ${name}` };
    }

    const at = raw.at === undefined ? undefined : atOf(raw.at, now);

    if (raw.at !== undefined && at === undefined) {
        return { ok: false, reason: "at is epoch ms or an ISO time" };
    }

    const texts: Record<string, string> = {};

    for (const field of ["commit", "repo", "note"] as const) {
        const value = raw[field];

        if (value === undefined || value === null) {
            continue;
        }

        if (typeof value !== "string" || value.length > MAX_CHECKPOINT_TEXT) {
            return { ok: false, reason: `${field} is a string of at most ${MAX_CHECKPOINT_TEXT} characters` };
        }

        texts[field] = value;
    }

    let dataJson: string | undefined;

    if (raw.data !== undefined) {
        dataJson = SafeJSON.stringify(raw.data, { strict: true });

        if (dataJson.length > MAX_CONTEXT_CHARS) {
            return {
                ok: false,
                reason: `data is ${dataJson.length} characters of JSON, more than ${MAX_CONTEXT_CHARS}`,
            };
        }
    }

    return {
        ok: true,
        checkpoint: {
            project,
            name,
            ...(at === undefined ? {} : { at }),
            ...texts,
            ...(raw.data === undefined ? {} : { data: raw.data }),
        },
        ...(dataJson === undefined ? {} : { dataJson }),
    };
}
