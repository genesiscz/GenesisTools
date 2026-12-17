import {
    BUILTIN_PRESETS,
    createPowerStore,
    describeOrigin,
    gateInfo,
    type PolicyOp,
    type PowerPolicy,
    resolveRule,
} from "@genesiscz/utils/power";
import * as p from "@genesiscz/utils/prompts/p";
import { checkDaemonGateKey, daemonGateId, getTask, upsertTask } from "../lib/config";
import { parseInterval } from "../lib/interval";
import { DEFAULT_RETENTION } from "../lib/register";
import type { DaemonTask } from "../lib/types";

export interface EditedTask {
    task: DaemonTask;
    /** The change to the rule of the task's gate `daemon.<name>`; null leaves the power rules alone. */
    powerOp: PolicyOp | null;
}

/**
 * The power rule of the task's gate: a preset, `inherit` (the domain default decides) or `keep` (its rule now).
 * Null: no change. A gate that is never held (`daemon.power-sample`) asks nothing.
 */
async function askPowerRule(name: string): Promise<PolicyOp | null | symbol> {
    const gate = daemonGateId(name);
    const check = checkDaemonGateKey(name);
    const info = gateInfo(gate);
    if (!check.ok || info === null) {
        return null;
    }

    const { policy } = createPowerStore().read();
    const gates = policy[info.domain].gates;
    const own = Object.hasOwn(gates, check.key) ? gates[check.key] : undefined;
    // What inherit leaves in force: the rule the gate resolves to once its own entry is gone (a pattern, or the domain).
    const withoutOwn: PowerPolicy = structuredClone(policy);
    delete withoutOwn[info.domain].gates[check.key];
    const inherited = resolveRule({ policy: withoutOwn, gate });
    const presets = { ...BUILTIN_PRESETS, ...policy.presets };
    const answer = await p.select({
        message: `Power rule (gate ${gate})`,
        initialValue: own === undefined ? "inherit" : "keep",
        options: [
            ...(own === undefined
                ? []
                : [
                      {
                          value: "keep",
                          label: "keep",
                          hint: "preset" in own ? `now: ${own.preset}` : "now: its own conditions",
                      },
                  ]),
            {
                value: "inherit",
                label: "inherit",
                hint: inherited
                    ? `${describeOrigin(inherited.origin)}: ${inherited.preset ?? "its own conditions"}`
                    : `no ${info.domain} default: runs on any power`,
            },
            ...Object.entries(presets).map(([preset, def]) => ({
                value: preset,
                label: preset,
                hint: def.description,
            })),
        ],
        cancel: "back",
    });

    if (p.isCancel(answer)) {
        return answer;
    }

    if (answer === "keep") {
        return null;
    }

    if (answer === "inherit") {
        return own === undefined ? null : { op: "clear-gate", key: check.key };
    }

    return { op: "set-gate", key: check.key, rule: { preset: answer } };
}

/** Saves the rule of the task's gate, then the task: a failed rule write never leaves the task running without it. */
export async function saveEditedTask(edit: EditedTask, by: string): Promise<void> {
    if (edit.powerOp !== null) {
        await createPowerStore().apply([edit.powerOp], by);
    }

    await upsertTask(edit.task);
}

export async function runTaskEditor(initial?: Partial<DaemonTask>): Promise<EditedTask | null> {
    const name = await p.text({
        message: "Task name",
        placeholder: "my-task",
        initialValue: initial?.name,
        validate(value = "") {
            if (!value.trim()) {
                return "Name is required";
            }

            if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
                return "Only letters, numbers, hyphens, and underscores";
            }
        },
        cancel: "back",
    });

    if (p.isCancel(name)) {
        return null;
    }

    if (!initial?.name) {
        const existing = await getTask(name);

        if (existing) {
            p.log.warn(`Task "${name}" already exists`);
            return null;
        }
    }

    const command = await p.text({
        message: "Shell command",
        placeholder: "echo hello",
        initialValue: initial?.command,
        validate(value = "") {
            if (!value.trim()) {
                return "Command is required";
            }
        },
        cancel: "back",
    });

    if (p.isCancel(command)) {
        return null;
    }

    const every = await p.text({
        message: "Run interval",
        placeholder: "every 5 minutes",
        initialValue: initial?.every,
        validate(value = "") {
            if (!value.trim()) {
                return "Interval is required";
            }

            try {
                parseInterval(value);
            } catch (err) {
                return err instanceof Error ? err.message : String(err);
            }
        },
        cancel: "back",
    });

    if (p.isCancel(every)) {
        return null;
    }

    const retries = await p.select({
        message: "Retries on failure",
        initialValue: String(initial?.retries ?? 3),
        options: [
            { value: "0", label: "0 — no retries" },
            { value: "1", label: "1 retry" },
            { value: "3", label: "3 retries (default)" },
            { value: "5", label: "5 retries" },
        ],
        cancel: "back",
    });

    if (p.isCancel(retries)) {
        return null;
    }

    const description = await p.text({
        message: "Description (optional)",
        placeholder: "What does this task do?",
        initialValue: initial?.description ?? "",
        cancel: "back",
    });

    if (p.isCancel(description)) {
        return null;
    }

    const powerOp = await askPowerRule(name);

    if (typeof powerOp === "symbol") {
        return null;
    }

    const initialRetention = initial?.retention ?? DEFAULT_RETENTION;
    const usesDefaultRetention =
        initialRetention.maxAgeDays === DEFAULT_RETENTION.maxAgeDays &&
        initialRetention.minRuns === DEFAULT_RETENTION.minRuns;

    const useDefaultRetention = await p.confirm({
        message: `Use default retention (${DEFAULT_RETENTION.maxAgeDays} days, keep ${DEFAULT_RETENTION.minRuns} runs)?`,
        initialValue: usesDefaultRetention,
        cancel: "back",
    });

    if (p.isCancel(useDefaultRetention)) {
        return null;
    }

    let retention = useDefaultRetention ? { ...DEFAULT_RETENTION } : initialRetention;

    if (!useDefaultRetention) {
        const maxAgeDaysRaw = await p.text({
            message: "Retention: delete run logs older than N days",
            initialValue: String(retention.maxAgeDays),
            validate(value = "") {
                const n = Number(value);

                if (!Number.isFinite(n) || n < 0) {
                    return "Enter a non-negative number of days";
                }
            },
            cancel: "back",
        });

        if (p.isCancel(maxAgeDaysRaw)) {
            return null;
        }

        const minRunsRaw = await p.text({
            message: "Retention: always keep at least N newest run logs",
            initialValue: String(retention.minRuns),
            validate(value = "") {
                const n = Number(value);

                if (!Number.isInteger(n) || n < 1) {
                    return "Enter an integer of at least 1";
                }
            },
            cancel: "back",
        });

        if (p.isCancel(minRunsRaw)) {
            return null;
        }

        retention = {
            maxAgeDays: Number(maxAgeDaysRaw),
            minRuns: Number(minRunsRaw),
        };
    }

    const confirmed = await p.confirm({
        message: `Create task "${name}"?`,
        cancel: "back",
    });

    if (p.isCancel(confirmed) || !confirmed) {
        return null;
    }

    return {
        task: {
            name,
            command,
            every,
            retries: parseInt(retries, 10),
            enabled: initial?.enabled ?? true,
            description: description || undefined,
            retention,
        },
        powerOp,
    };
}
