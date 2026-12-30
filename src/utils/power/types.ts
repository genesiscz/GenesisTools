import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import type { GateFamily, GateId } from "./catalog";

/** Whose work a gate holds: `dev` (checks on code) or `tooling` (what GenesisTools does on its own). */
export const DOMAINS = ["dev", "tooling"] as const;
export type Domain = (typeof DOMAINS)[number];

export function isDomain(name: string): name is Domain {
    return DOMAINS.some((domain) => domain === name);
}

/** skip: continue as passed; refuse: exit 75, never a pass; defer: the daemon tries again later. */
export type HoldAction = "skip" | "refuse" | "defer";

/** The keys of one condition AND together; a preset's `holdWhen` ORs its conditions. Rows: `CONDITIONS`. */
export interface PowerCondition {
    on?: "battery" | "ac";
    /** 1 to 100; never true without a battery. */
    batteryBelow?: number;
    /** On AC through a charger rated under N W; never true on battery or with an unreported charger. */
    adapterWattsBelow?: number;
    /** The battery gives power: on battery, or a charger too weak for the load. */
    draining?: true;
    lidClosed?: boolean;
    /** A process that is not a macOS daemon keeps the Mac awake (Amphetamine, caffeinate). */
    keepAwake?: boolean;
    /** Any of these processes keeps the Mac awake (names as `pmset -g assertions` prints them). */
    keepAwakeBy?: string[];
    lowPowerMode?: boolean;
    thermalNotNominal?: true;
    systemWattsAbove?: number;
    wallWattsBelow?: number;
    /** The keyboard or the pointer was used in the last N minutes, and the screen is not locked. */
    inUse?: number;
}

export interface PresetDef {
    description?: string;
    /** At least one condition. */
    holdWhen: PowerCondition[];
}

/** A gate entry: a preset by name, or its own conditions. */
export type GateRule = { preset: string } | { holdWhen: PowerCondition[] };

/** One domain of `power` in config.json: its default preset and its per-gate entries (exact ids or `<prefix>.*`). */
export interface DomainPolicy {
    preset?: string;
    gates: Record<string, GateRule>;
}

/** The parsed `power` key: user presets plus one block per domain. Shipped default: everything empty. */
export interface PowerPolicy {
    presets: Record<string, PresetDef>;
    dev: DomainPolicy;
    tooling: DomainPolicy;
}

/** An entry the parser ignored, by JSON path (`power.dev.gates.pre-push.nope`). */
export interface PolicyProblem {
    path: string;
    message: string;
}

export type PauseScope = "all" | Domain;

export interface Pause {
    at: number;
    /** null: until resumed. */
    until: number | null;
    by: string;
    reason?: string;
}

export interface PauseState {
    pauses: Partial<Record<PauseScope, Pause>>;
}

/** What the environment says before any rule: `GT_POWER=off`, `CI`, and an outer gate's `GT_POWER_DECIDED`. */
export interface GateOverrides {
    force: boolean;
    ci: boolean;
    outer: { gate: string; at: number } | null;
}

/** Everything a decision reads from disk: the rules, the problems found in them, the pauses, the rules' revision. */
export interface PowerInputs {
    policy: PowerPolicy;
    problems: readonly PolicyProblem[];
    pauses: PauseState;
    /** Short hash of the canonical `power` fragment; `apply` refuses a stale `expectedRevision`. */
    revision: string;
}

export type RuleOrigin = { kind: "gate"; key: string; domain: Domain } | { kind: "domain"; domain: Domain };

export interface ResolvedRule {
    /** The preset's name; null for a gate's own conditions. */
    preset: string | null;
    holdWhen: readonly PowerCondition[];
    origin: RuleOrigin;
}

export type RunWhy =
    | { kind: "ungated"; reason: string }
    | { kind: "unknown-gate" }
    | { kind: "outer"; gate: string; at: number }
    | { kind: "forced" }
    | { kind: "ci" }
    | { kind: "paused"; scope: PauseScope; until: number | null }
    | { kind: "no-rule" }
    | { kind: "off"; rule: ResolvedRule }
    | { kind: "power-unknown"; rule: ResolvedRule; reasons: string[] }
    | { kind: "clear"; rule: ResolvedRule };

export interface Hold {
    action: HoldAction;
    domain: Domain;
    family: GateFamily;
    rule: ResolvedRule;
    /** The first condition of the rule that matched. */
    matched: PowerCondition;
    /** One phrase per key of the matched condition, read from the snapshot. */
    reasons: string[];
    snapshot: PowerSnapshot;
}

export type GateVerdict = { gate: GateId; run: true; why: RunWhy } | { gate: GateId; run: false; hold: Hold };
export type HeldVerdict = Extract<GateVerdict, { run: false }>;

/** Where a gate sits and what it would run, for the hold sentence and the metrics context. */
export interface GateCaller {
    /** "GenesisTools pre-push", "daemon task disk-build-purge". */
    where: string;
    /** "bun run typecheck --prefer-tsc-rs". */
    command: string;
    /** The command a person runs to force it (`GT_POWER=off git push`); default `GT_POWER=off <command>`. */
    rerun?: string;
    /** A deferred daemon task: when it tries again (epoch ms). */
    retryAt?: number;
}
