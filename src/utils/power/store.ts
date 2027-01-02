import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getGenesisToolsStorage } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { Storage } from "@genesiscz/utils/storage";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { checkGateKey, type GateKey } from "./catalog";
import {
    emptyPolicy,
    gateEntryProblem,
    livePauses,
    PAUSE_SCOPES,
    parsePauses,
    parsePolicy,
    policyRevision,
    presetDefSchema,
    presetExists,
    presetNameSchema,
    RESERVED_PRESET_NAMES,
} from "./policy";
import { isBuiltinPreset } from "./presets";
import {
    DOMAINS,
    type Domain,
    type GateRule,
    type PauseScope,
    type PauseState,
    type PolicyProblem,
    type PowerInputs,
    type PresetDef,
} from "./types";

const { log } = logger.scoped("power");

/** One change of the rules. The domain of a gate op comes from its family, so a caller never passes it. */
export type PolicyOp =
    | { op: "set-gate"; key: GateKey; rule: GateRule }
    /** Removes the entry: the gate inherits again (pattern, then its domain). */
    | { op: "clear-gate"; key: GateKey }
    | { op: "set-domain"; domain: Domain; preset: string }
    | { op: "clear-domain"; domain: Domain }
    | { op: "put-preset"; name: string; preset: PresetDef }
    /** Refused while a rule uses the preset, unless `replaceWith` names the preset those rules switch to. */
    | { op: "remove-preset"; name: string; replaceWith?: string }
    /** Sets each entry only where no entry for that exact key exists: a migration never overwrites a choice. */
    | { op: "seed-gates"; rules: ReadonlyArray<{ key: GateKey; rule: GateRule }> };

/** An op the rules refuse; nothing was written. */
export class PolicyOpError extends Error {
    readonly op: PolicyOp;

    constructor(op: PolicyOp, message: string) {
        super(`${op.op}: ${message}`);
        this.name = "PolicyOpError";
        this.op = op;
    }
}

/** The rules changed since the caller read them (`expectedRevision` is stale); nothing was written. */
export class PowerRevisionConflictError extends Error {
    readonly expected: string;
    readonly actual: string;

    constructor(input: { expected: string; actual: string }) {
        super(`the power rules changed since they were read (revision ${input.actual}, expected ${input.expected})`);
        this.name = "PowerRevisionConflictError";
        this.expected = input.expected;
        this.actual = input.actual;
    }
}

export interface PowerStore {
    /** Sync, unlocked, never writes, never throws: a broken file reads as no rules plus a problem. */
    read(): PowerInputs;
    apply(ops: readonly PolicyOp[], by: string, options?: { expectedRevision?: string }): Promise<PowerInputs>;
    pause(input: { scope: PauseScope; forMs: number | null; by: string; reason?: string }): Promise<PauseState>;
    resume(input: { scope: PauseScope | "every"; by: string }): Promise<PauseState>;
    readonly configPath: string;
    readonly statePath: string;
}

export interface PowerStoreOptions {
    /** Default: the GenesisTools config (`~/.genesis-tools/GenesisTools/config.json`). */
    storage?: Storage;
    /** Default: `power-state.json` beside that config. */
    statePath?: string;
    now?: () => number;
}

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectAt(parent: JsonObject, key: string): JsonObject {
    const current = parent[key];
    if (isRecord(current)) {
        return current;
    }

    const created: JsonObject = {};
    parent[key] = created;
    return created;
}

function gateDomain(op: PolicyOp, key: string): Domain {
    const check = checkGateKey(key);
    if (!check.ok) {
        throw new PolicyOpError(op, check.message);
    }

    return check.domain;
}

function setGateEntry(input: {
    working: JsonObject;
    op: PolicyOp;
    key: GateKey;
    rule: GateRule;
    onlyIfAbsent: boolean;
}): void {
    const domain = gateDomain(input.op, input.key);
    const problem = gateEntryProblem({
        key: input.key,
        value: input.rule,
        domain,
        policy: parsePolicy(input.working).policy,
    });
    if (problem !== null) {
        throw new PolicyOpError(input.op, `${input.key}: ${problem}`);
    }

    const gates = objectAt(objectAt(input.working, domain), "gates");
    if (input.onlyIfAbsent && Object.hasOwn(gates, input.key)) {
        return;
    }

    gates[input.key] = input.rule;
}

/** Where a preset is used, by JSON path. */
function presetReferences(working: JsonObject, name: string): string[] {
    const refs: string[] = [];
    for (const domain of DOMAINS) {
        const block = working[domain];
        if (!isRecord(block)) {
            continue;
        }

        if (block.preset === name) {
            refs.push(`power.${domain}.preset`);
        }

        const gates = block.gates;
        if (!isRecord(gates)) {
            continue;
        }

        for (const [key, rule] of Object.entries(gates)) {
            if (isRecord(rule) && rule.preset === name) {
                refs.push(`power.${domain}.gates.${key}`);
            }
        }
    }

    return refs;
}

function replacePreset(input: { working: JsonObject; from: string; to: string }): void {
    for (const domain of DOMAINS) {
        const block = input.working[domain];
        if (!isRecord(block)) {
            continue;
        }

        if (block.preset === input.from) {
            block.preset = input.to;
        }

        const gates = block.gates;
        if (!isRecord(gates)) {
            continue;
        }

        for (const rule of Object.values(gates)) {
            if (isRecord(rule) && rule.preset === input.from) {
                rule.preset = input.to;
            }
        }
    }
}

function applyOne(working: JsonObject, op: PolicyOp): void {
    switch (op.op) {
        case "set-gate":
            setGateEntry({ working, op, key: op.key, rule: op.rule, onlyIfAbsent: false });
            return;
        case "seed-gates":
            for (const entry of op.rules) {
                setGateEntry({ working, op, key: entry.key, rule: entry.rule, onlyIfAbsent: true });
            }

            return;
        case "clear-gate": {
            const domain = gateDomain(op, op.key);
            const block = working[domain];
            if (isRecord(block) && isRecord(block.gates)) {
                delete block.gates[op.key];
            }

            return;
        }
        case "set-domain":
            if (!presetExists(parsePolicy(working).policy, op.preset)) {
                throw new PolicyOpError(op, `no preset named "${op.preset}"`);
            }

            objectAt(working, op.domain).preset = op.preset;
            return;
        case "clear-domain": {
            const block = working[op.domain];
            if (isRecord(block)) {
                delete block.preset;
            }

            return;
        }
        case "put-preset": {
            if (isBuiltinPreset(op.name)) {
                throw new PolicyOpError(op, `"${op.name}" is a built-in preset`);
            }

            if (RESERVED_PRESET_NAMES.includes(op.name)) {
                throw new PolicyOpError(op, `"${op.name}" is reserved: the rule editors offer it beside the presets`);
            }

            const name = presetNameSchema.safeParse(op.name);
            const def = presetDefSchema.safeParse(op.preset);
            if (!name.success || !def.success) {
                throw new PolicyOpError(op, `"${op.name}" is not a valid preset`);
            }

            objectAt(working, "presets")[op.name] = def.data;
            return;
        }
        case "remove-preset": {
            const presets = working.presets;
            if (!isRecord(presets) || !Object.hasOwn(presets, op.name)) {
                return;
            }

            const refs = presetReferences(working, op.name);
            if (refs.length > 0 && op.replaceWith === undefined) {
                throw new PolicyOpError(op, `"${op.name}" is used by ${refs.join(", ")}; pass replaceWith`);
            }

            if (op.replaceWith !== undefined) {
                if (op.replaceWith === op.name || !presetExists(parsePolicy(working).policy, op.replaceWith)) {
                    throw new PolicyOpError(op, `no other preset named "${op.replaceWith}"`);
                }

                replacePreset({ working, from: op.name, to: op.replaceWith });
            }

            delete presets[op.name];
            return;
        }
    }
}

/**
 * Applies ops to the RAW `power` fragment and returns the new fragment. Pure: it touches only the keys the ops name,
 * so a hand-written entry the parser ignores survives. Throws `PolicyOpError` on the first refused op.
 */
export function applyOpsToRaw(fragment: unknown, ops: readonly PolicyOp[]): JsonObject {
    const working: JsonObject = isRecord(fragment) ? structuredClone(fragment) : {};
    for (const op of ops) {
        applyOne(working, op);
    }

    return working;
}

function readJson(path: string): { ok: true; value: unknown } | { ok: false; message: string } {
    if (!existsSync(path)) {
        return { ok: true, value: undefined };
    }

    try {
        return { ok: true, value: SafeJSON.parse(readFileSync(path, "utf8")) };
    } catch (err) {
        log.debug({ err, path }, "power: a file does not parse");
        return { ok: false, message: `${path} does not parse` };
    }
}

export function createPowerStore(options: PowerStoreOptions = {}): PowerStore {
    const storage = options.storage ?? getGenesisToolsStorage();
    const configPath = storage.getConfigPath();
    const statePath =
        options.statePath ??
        (options.storage
            ? join(storage.getBaseDir(), "power-state.json")
            : toolDataDir("GenesisTools", "power-state.json"));
    const now = options.now ?? Date.now;

    const read = (): PowerInputs => {
        const problems: PolicyProblem[] = [];
        const config = readJson(configPath);
        let fragment: unknown;
        if (!config.ok) {
            problems.push({ path: "config.json", message: config.message });
        } else if (isRecord(config.value)) {
            fragment = config.value.power;
        }

        const parsed = config.ok ? parsePolicy(fragment) : { policy: emptyPolicy(), problems: [] };
        problems.push(...parsed.problems);
        const state = readJson(statePath);
        const pauses = state.ok ? parsePauses(state.value) : { pauses: { pauses: {} }, problems: [] };
        if (!state.ok) {
            problems.push({ path: "power-state.json", message: state.message });
        }

        problems.push(...pauses.problems);
        return {
            policy: parsed.policy,
            problems,
            pauses: livePauses(pauses.pauses, now()),
            revision: policyRevision(fragment),
        };
    };

    const writeState = async (change: (state: PauseState) => void): Promise<PauseState> => {
        return storage.withFileLock({
            file: statePath,
            fn: async () => {
                const current = readJson(statePath);
                const state = livePauses(parsePauses(current.ok ? current.value : undefined).pauses, now());
                change(state);
                mkdirSync(dirname(statePath), { recursive: true });
                atomicWriteFileSync(statePath, `${SafeJSON.stringify(state, null, 2)}\n`);
                return state;
            },
        });
    };

    return {
        configPath,
        statePath,
        read,
        async apply(ops, by, applyOptions = {}) {
            await storage.atomicConfigUpdate<JsonObject>((config) => {
                const actual = policyRevision(config.power);
                if (applyOptions.expectedRevision !== undefined && applyOptions.expectedRevision !== actual) {
                    throw new PowerRevisionConflictError({ expected: applyOptions.expectedRevision, actual });
                }

                config.power = applyOpsToRaw(config.power, ops);
            });
            log.info({ ops, by, configPath, fileOnly: true }, "power: rules changed");
            return read();
        },
        async pause(input) {
            const until = input.forMs === null ? null : now() + input.forMs;
            const state = await writeState((current) => {
                current.pauses[input.scope] = { at: now(), until, by: input.by, reason: input.reason };
            });
            log.info(
                { scope: input.scope, until, by: input.by, reason: input.reason, statePath, fileOnly: true },
                "power: rules paused"
            );
            return state;
        },
        async resume(input) {
            const state = await writeState((current) => {
                const scopes: readonly PauseScope[] = input.scope === "every" ? PAUSE_SCOPES : [input.scope];
                for (const scope of scopes) {
                    delete current.pauses[scope];
                }
            });
            log.info({ scope: input.scope, by: input.by, statePath, fileOnly: true }, "power: rules resumed");
            return state;
        },
    };
}
