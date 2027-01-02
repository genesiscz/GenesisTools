import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { dayLogName, dayLogsDir, listDayLogs } from "@genesiscz/utils/logger/day-logs";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { gateInfo } from "./catalog";
import { type PowerSnapshot, signalValue } from "./snapshot";
import type { GateVerdict, HeldVerdict } from "./types";

/**
 * What the rules did, one line for each change: a job that has to wait from now on, a job that may run again. The
 * doors that act on an answer write it (`enforceGate`, `runGated`, the daemon's tick); a question (`check`, the
 * status, `explain`) never does. A check on code has no state to change, so each one that was held is a line.
 */

const log = logger.child({ component: "power:log" });

const waitingSchema = z.object({ gate: z.string(), because: z.string() });
const changeSchema = z.object({
    kind: z.literal("change"),
    at: z.number(),
    /** The Mac at that moment: "battery → charger, 33 %". */
    mac: z.string(),
    /** The gates that may run again. */
    free: z.array(z.string()),
    /** The gates that wait from now on. */
    held: z.array(waitingSchema),
    /** The gates of the same question that waited before and still wait. */
    still: z.array(waitingSchema),
});
const holdSchema = z.object({
    kind: z.literal("hold"),
    at: z.number(),
    gate: z.string(),
    because: z.string(),
    /** "GenesisTools pre-push". */
    where: z.string(),
});
const entrySchema = z.discriminatedUnion("kind", [changeSchema, holdSchema]);

export type PowerWaiting = z.infer<typeof waitingSchema>;
export type PowerLogEntry = z.infer<typeof entrySchema>;
export type PowerLogKind = PowerLogEntry["kind"];

const memorySchema = z.object({
    /** Where the power came from at the last change. */
    source: z.string().nullable(),
    gates: z.record(
        z.string(),
        z.object({
            /** Since when it waits; null while it may run. */
            held: z.object({ since: z.number(), because: z.string() }).nullable(),
            /** The last wait that ended. */
            last: z.object({ from: z.number(), to: z.number(), because: z.string() }).nullable(),
        })
    ),
});

/** The last answer of each gate that ever waited: what the next answer is compared with. */
export type PowerMemory = z.infer<typeof memorySchema>;

export interface PowerLogPaths {
    /** The folder of the day files. */
    logs?: string;
    memory?: string;
}

const memoryPath = (paths: PowerLogPaths) => paths.memory ?? toolDataDir("power", "held.json");

export function readPowerMemory(paths: PowerLogPaths = {}): PowerMemory {
    try {
        const parsed = memorySchema.safeParse(
            SafeJSON.parse(readFileSync(memoryPath(paths), "utf8"), { strict: true })
        );
        if (parsed.success) {
            return parsed.data;
        }

        log.warn({ path: memoryPath(paths), issues: parsed.error.issues }, "power: the last answers do not parse");
    } catch (error) {
        if (!isMissingFileError(error)) {
            log.warn({ error, path: memoryPath(paths) }, "power: the last answers could not be read");
        }
    }

    return { source: null, gates: {} };
}

const SOURCE_WORDS: Record<string, string> = { ac: "charger", battery: "battery", ups: "UPS" };

/** "battery → charger, 33 %", or "battery, 53 %" when the power comes from the same place as before. */
function macWords(before: string | null, snapshot: PowerSnapshot): { source: string | null; text: string | null } {
    const battery = signalValue(snapshot, "battery");
    if (!battery) {
        return { source: before, text: null };
    }

    const now = SOURCE_WORDS[battery.source] ?? battery.source;
    const from = before !== null && before !== battery.source ? `${SOURCE_WORDS[before] ?? before} → ` : "";
    const percent = battery.battery ? `, ${battery.battery.percent} %` : "";
    return { source: battery.source, text: `${from}${now}${percent}` };
}

/** Why they may run again, when it was not the Mac that changed. */
function rulesWords(freed: readonly GateVerdict[]): string | null {
    const kinds = new Set(freed.map((verdict) => (verdict.run ? verdict.why.kind : null)));
    if (kinds.has("paused")) {
        return "the rules are paused";
    }

    return kinds.has("off") || kinds.has("no-rule") ? "the rules changed" : null;
}

const becauseOf = (verdict: HeldVerdict) => verdict.hold.reasons.join(" and ");

/** An answer that says something about the gate: not one forced from outside, and not one for a Mac that did not say. */
function isAnswer(verdict: GateVerdict): boolean {
    if (gateInfo(verdict.gate)?.domain !== "tooling") {
        return false;
    }

    return !verdict.run || !["power-unknown", "outer", "forced", "ci", "unknown-gate"].includes(verdict.why.kind);
}

/** What a caller knows about the gates at one moment. */
export interface PowerAnswers {
    verdicts: readonly GateVerdict[];
    snapshot: PowerSnapshot;
    now: number;
    /** The gates of every background task that is switched on, from a caller that knows them all. */
    tasks?: ReadonlySet<string>;
}

/** The gates that wait, as the last answers say. */
export function waitingGates(memory: PowerMemory): string[] {
    return Object.keys(memory.gates).filter((gate) => memory.gates[gate]?.held);
}

/**
 * What changed since the last answers; null when nothing did. A task that was switched off or removed waits for nothing
 * any more, which is no news about the Mac: it leaves the memory without a line. Pure.
 */
export function changeOf(
    input: PowerAnswers & { memory: PowerMemory }
): { entry: PowerLogEntry | null; memory: PowerMemory } | null {
    const gates = { ...input.memory.gates };
    const ended = (held: { since: number; because: string }) => ({
        held: null,
        last: { from: held.since, to: input.now, because: held.because },
    });
    const gone = waitingGates(input.memory).filter(
        (gate) => gate.startsWith("daemon.") && input.tasks?.has(gate) === false
    );
    for (const gate of gone) {
        const held = gates[gate]?.held;
        if (held) {
            gates[gate] = ended(held);
        }
    }

    const free: string[] = [];
    const held: PowerWaiting[] = [];
    const still: PowerWaiting[] = [];

    for (const verdict of input.verdicts.filter(isAnswer)) {
        const before = gates[verdict.gate] ?? { held: null, last: null };

        if (!verdict.run) {
            const because = becauseOf(verdict);
            (before.held ? still : held).push({ gate: verdict.gate, because });
            gates[verdict.gate] = { ...before, held: before.held ?? { since: input.now, because } };
            continue;
        }

        if (before.held) {
            free.push(verdict.gate);
            gates[verdict.gate] = ended(before.held);
        }
    }

    if (free.length === 0 && held.length === 0) {
        return gone.length === 0 ? null : { entry: null, memory: { source: input.memory.source, gates } };
    }

    const mac = macWords(input.memory.source, input.snapshot);
    const rules = rulesWords(input.verdicts.filter((verdict) => free.includes(verdict.gate)));
    const words = [mac.text, rules].filter((text) => text !== null).join(", ");
    return {
        entry: { kind: "change", at: input.now, mac: words || "the battery was not read", free, held, still },
        memory: { source: mac.source, gates },
    };
}

function append(entry: PowerLogEntry, paths: PowerLogPaths): void {
    const dir = paths.logs ?? dayLogsDir();
    mkdirSync(dir, { recursive: true });
    const name = dayLogName(formatLocalDate(new Date(entry.at)), "power");
    appendFileSync(join(dir, name), `${SafeJSON.stringify(entry)}\n`);
}

/**
 * Compares the answers with the last ones and writes a line when one changed. The file of the last answers is written
 * only then, so a minute without a change costs one small read. A failure is logged: the log never stops a job.
 */
export async function noteAnswers(input: PowerAnswers, paths: PowerLogPaths = {}): Promise<PowerLogEntry | null> {
    try {
        if (changeOf({ ...input, memory: readPowerMemory(paths) }) === null) {
            return null;
        }

        const path = memoryPath(paths);
        mkdirSync(dirname(path), { recursive: true });
        return await withFileLock(`${path}.lock`, async () => {
            // Another process may have written the same change in between.
            const change = changeOf({ ...input, memory: readPowerMemory(paths) });
            if (change === null) {
                return null;
            }

            atomicWriteFileSync(path, `${SafeJSON.stringify(change.memory, null, 2)}\n`);
            if (change.entry) {
                append(change.entry, paths);
            }

            return change.entry;
        });
    } catch (error) {
        log.warn({ error }, "power: a change of the answers could not be written");
        return null;
    }
}

/** One check on code that the rules held. */
export function noteHold(input: { verdict: HeldVerdict; where: string; now: number }, paths: PowerLogPaths = {}): void {
    try {
        append(
            {
                kind: "hold",
                at: input.now,
                gate: input.verdict.gate,
                because: becauseOf(input.verdict),
                where: input.where,
            },
            paths
        );
    } catch (error) {
        log.warn({ error }, "power: a held check could not be written");
    }
}

/** The lines since a moment, oldest first. */
export function readPowerLog(input: { since: number; paths?: PowerLogPaths }): PowerLogEntry[] {
    const first = formatLocalDate(new Date(input.since));
    const entries: PowerLogEntry[] = [];

    for (const file of listDayLogs({ kind: "power", dir: input.paths?.logs }).filter(({ day }) => day >= first)) {
        for (const line of readLinesSync(file.path)) {
            const parsed = parseEntry(line, file.path);
            if (parsed && parsed.at >= input.since) {
                entries.push(parsed);
            }
        }
    }

    return entries.sort((a, b) => a.at - b.at);
}

function parseEntry(line: string, path: string): PowerLogEntry | null {
    if (line.trim() === "") {
        return null;
    }

    try {
        const parsed = entrySchema.safeParse(SafeJSON.parse(line, { strict: true }));
        if (parsed.success) {
            return parsed.data;
        }

        log.debug({ path, issues: parsed.error.issues }, "power: a line of the log has another shape");
    } catch (error) {
        log.debug({ error, path }, "power: a line of the log does not parse");
    }

    return null;
}
