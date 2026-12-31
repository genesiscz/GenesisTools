import { powerRulesCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import type { PowerGateName } from "./define";
import type { Domain, HoldAction } from "./types";

interface MemberDef {
    title: string;
    /** The command it stands for, for the editor and `rules --json`. */
    runs?: string;
    /** The `check` dim of `check.run`: one name across hook stages and direct runs. */
    check: string;
}

interface FamilyDef {
    domain: Domain;
    action: HoldAction;
    /** Any member name is a gate (daemon tasks, jobs); a closed family lists its members. */
    open: boolean;
    members: Record<string, MemberDef>;
    /** Members that are never held, each with the reason. They cannot be configured. */
    ungated: Record<string, string>;
}

/**
 * Every gate family. The family fixes the domain and what "held" means, so the config never states either.
 * A new static gate is one member row plus its call site; `catalog.test.ts` reads the hooks.
 */
export const GATE_FAMILIES = {
    "pre-commit": {
        domain: "dev",
        action: "skip",
        open: false,
        ungated: {},
        members: {
            biome: { title: "Format staged files", runs: "biome check --write --staged", check: "biome" },
            "biome-dashboard": {
                title: "Format staged dashboard files",
                runs: "biome check --write --staged",
                check: "biome",
            },
            json: { title: "Staged JSON parses", runs: "bun scripts/ci/check-json.ts --staged", check: "json" },
            "lost-comments": {
                title: "No comment deleted with an import",
                runs: "bun scripts/ci/check-lost-comments.ts --staged",
                check: "lost-comments",
            },
        },
    },
    "pre-push": {
        domain: "dev",
        action: "skip",
        open: false,
        ungated: {
            "placeholder-check": "the personal-data probe runs only here; CI cannot repeat it",
            "stack-children": "it moves the stacked PRs of this exact push",
        },
        members: {
            biome: { title: "Biome on the changed files", runs: "bunx biome check", check: "biome" },
            "lint-rules": {
                title: "Lint rules on the push range",
                runs: "lint-rules --no-rosters --changed",
                check: "lint-rules",
            },
            "lint-dashboard": {
                title: "Biome on the history dashboard",
                runs: "bun run lint:dashboard",
                check: "lint-dashboard",
            },
            typecheck: {
                title: "Typecheck changed projects",
                runs: "bun run typecheck --prefer-tsc-rs",
                check: "typecheck",
            },
            "guard.logging-guard": {
                title: "Logging guard",
                runs: "bash scripts/ci/logging-guard.sh",
                check: "logging-guard",
            },
            "guard.ai-credentials-guard": {
                title: "AI credentials guard",
                runs: "bash scripts/ci/ai-credentials-guard.sh",
                check: "ai-credentials-guard",
            },
            "guard.pid-safety-guard": {
                title: "PID safety guard",
                runs: "bash scripts/ci/pid-safety-guard.sh",
                check: "pid-safety-guard",
            },
            "guard.package-boundaries": {
                title: "Package boundaries",
                runs: "bun scripts/ci/check-package-boundaries.ts",
                check: "package-boundaries",
            },
            "guard.plugin-standalone": {
                title: "Plugin stands alone",
                runs: "bun scripts/ci/check-plugin-standalone.ts",
                check: "plugin-standalone",
            },
            "guard.plugin-vendored": {
                title: "Vendored harness plugin is current",
                runs: "bun scripts/gen-harness-plugin.ts --check",
                check: "plugin-vendored",
            },
            "guard.jev-instrumentation": {
                title: "Jev instrumentation guard",
                runs: "bun scripts/ci/jev-instrumentation-guard.ts",
                check: "jev-instrumentation",
            },
            "guard.entrypoint-imports": {
                title: "Entry point import guard",
                runs: "bun scripts/ci/entrypoint-import-guard.ts",
                check: "entrypoint-imports",
            },
        },
    },
    "commit-msg": {
        domain: "dev",
        action: "skip",
        open: false,
        ungated: { "check-commits": "the subject check is cheap, and a wrong subject is costly to fix after a push" },
        members: {},
    },
    run: {
        domain: "dev",
        action: "refuse",
        open: false,
        ungated: {},
        members: {
            "test.suite": { title: "Whole test suite", runs: "bun run test", check: "test" },
            "test.files": { title: "Named test files", runs: "bun run test <paths>", check: "test" },
            typecheck: { title: "Typecheck changed projects", runs: "bun run typecheck", check: "typecheck" },
            "typecheck.all": { title: "Typecheck every project", runs: "bun run typecheck:all", check: "typecheck" },
            "lint-rules": { title: "Lint rules", runs: "bun run lint:rules", check: "lint-rules" },
            "lint-rules.all": { title: "Full lint audit with rosters", runs: "lint-rules --all", check: "lint-rules" },
            "lint-rules.rosters": {
                title: "Lint rule rosters",
                runs: "lint-rules (roster part)",
                check: "lint-rules-rosters",
            },
            "lint-biome": { title: "Biome on the whole repo", runs: "bun run lint:biome", check: "biome" },
            "lint-dashboard": {
                title: "Biome on the history dashboard",
                runs: "bun run lint:dashboard",
                check: "lint-dashboard",
            },
        },
    },
    daemon: {
        domain: "tooling",
        action: "defer",
        open: true,
        members: {},
        ungated: {
            "power-sample": "the sampler must see the battery it reports on",
            "pool-look": "it measures how the Mac feels in every power state",
        },
    },
    job: {
        domain: "tooling",
        action: "skip",
        open: true,
        ungated: {},
        members: {
            "build-purge": { title: "GenesisClaude build purge --apply", check: "build-purge" },
            "cold-compress": { title: "GenesisClaude cold compress --apply", check: "cold-compress" },
            "docker-prune": { title: "GenesisClaude docker prune", check: "docker-prune" },
        },
    },
} as const satisfies Record<string, FamilyDef>;

export type GateFamily = keyof typeof GATE_FAMILIES;
type Families = typeof GATE_FAMILIES;

/** The literal ids of every static member: a typo at a TS call site does not compile. */
export type KnownGateId = { [F in GateFamily]: `${F}.${keyof Families[F]["members"] & string}` }[GateFamily];
export type UngatedGateId = { [F in GateFamily]: `${F}.${keyof Families[F]["ungated"] & string}` }[GateFamily];
/** Any gate: a static member, an ungated one, or a member of an open family (`daemon.<task>`, `job.<name>`). */
export type GateId = `${GateFamily}.${string}`;
/** The gates a caller outside the daemon may enforce: defer gates belong to the daemon's loop. */
export type RunnableGateId = KnownGateId | `job.${string}`;
/** A config key: an exact gate id, or a segment prefix ending in `.*` (the longest match wins, an exact id first). */
export type GateKey = GateId | `${string}.*`;

export const GATE_FAMILY_NAMES = Object.keys(GATE_FAMILIES).filter(isGateFamily);

export function isGateFamily(name: string): name is GateFamily {
    return Object.hasOwn(GATE_FAMILIES, name);
}

export interface GateInfo {
    id: GateId;
    family: GateFamily;
    member: string;
    domain: Domain;
    action: HoldAction;
    title: string;
    /** What it does, in words a person knows; null when nobody wrote it. */
    explain: string | null;
    runs: string | null;
    check: string;
    /** Why it is never held; null for a gate the rules may hold. */
    ungated: string | null;
}

/**
 * The family and member of a gate id; null for an unknown family or an unknown member of a closed family. A name from
 * `definePowerGate()` gives it its title.
 */
export function gateInfo(id: string, name?: PowerGateName): GateInfo | null {
    const dot = id.indexOf(".");
    if (dot <= 0 || dot === id.length - 1) {
        return null;
    }

    const familyName = id.slice(0, dot);
    const member = id.slice(dot + 1);
    if (!isGateFamily(familyName)) {
        return null;
    }

    const family: FamilyDef = GATE_FAMILIES[familyName];
    const ungated = Object.hasOwn(family.ungated, member) ? family.ungated[member] : null;
    const def = Object.hasOwn(family.members, member) ? family.members[member] : null;
    if (def === null && ungated === null && !family.open) {
        return null;
    }

    return {
        id: `${familyName}.${member}`,
        family: familyName,
        member,
        domain: family.domain,
        action: family.action,
        title: name?.title ?? def?.title ?? member,
        explain: name?.explain ?? null,
        runs: def?.runs ?? null,
        check: def?.check ?? member,
        ungated,
    };
}

/** Every static gate, plus one per daemon task and job name given (open families have no fixed list). */
export function listGates(
    input: { daemonTasks?: readonly string[]; jobs?: readonly string[]; names?: readonly PowerGateName[] } = {}
): GateInfo[] {
    const names = new Map<string, PowerGateName>(input.names?.map((name) => [name.id, name]));
    const ids = new Set<string>([...names.keys()].filter((id) => id.startsWith("job.")));
    for (const familyName of GATE_FAMILY_NAMES) {
        const family: FamilyDef = GATE_FAMILIES[familyName];
        for (const member of [...Object.keys(family.members), ...Object.keys(family.ungated)]) {
            ids.add(`${familyName}.${member}`);
        }
    }

    for (const task of input.daemonTasks ?? []) {
        ids.add(`daemon.${task}`);
    }

    for (const job of input.jobs ?? []) {
        ids.add(`job.${job}`);
    }

    return [...ids].map((id) => gateInfo(id, names.get(id))).filter((info): info is GateInfo => info !== null);
}

/** A config key, checked: an exact id the rules may hold, or `<family>[.<prefix>].*`. */
export type GateKeyCheck =
    | { ok: true; key: GateKey; family: GateFamily; domain: Domain; pattern: boolean }
    | { ok: false; message: string };

export function checkGateKey(key: string): GateKeyCheck {
    if (key.endsWith(".*")) {
        const prefix = key.slice(0, -2);
        const familyName = prefix.split(".")[0];
        if (prefix.length === 0 || prefix.includes("*") || !isGateFamily(familyName)) {
            return { ok: false, message: `"${key}" names no gate family (${GATE_FAMILY_NAMES.join(", ")})` };
        }

        // A closed family lists every gate it has, so a pattern there must cover one of them (a typo never does).
        const family: FamilyDef = GATE_FAMILIES[familyName];
        const pattern = `${prefix}.*`;
        if (
            !family.open &&
            !Object.keys(family.members).some((member) => patternCovers(pattern, `${familyName}.${member}`))
        ) {
            return {
                ok: false,
                message: `"${key}" covers no ${familyName} gate the rules may hold (${powerRulesCommand()} --json lists them)`,
            };
        }

        return {
            ok: true,
            key: `${prefix}.*`,
            family: familyName,
            domain: GATE_FAMILIES[familyName].domain,
            pattern: true,
        };
    }

    const info = gateInfo(key);
    if (!info) {
        return { ok: false, message: `"${key}" is not a gate (${powerRulesCommand()} --json lists them)` };
    }

    if (info.ungated !== null) {
        return { ok: false, message: `"${key}" is never held: ${info.ungated}` };
    }

    return { ok: true, key: info.id, family: info.family, domain: info.domain, pattern: false };
}

/** True when a `<prefix>.*` key covers the gate id. */
export function patternCovers(pattern: string, id: string): boolean {
    return pattern.endsWith(".*") && id.startsWith(pattern.slice(0, -1));
}
