import { IN_USE_HOLD_LIMIT_MS, POWER_RECHECK_MS } from "@app/daemon/lib/config";
import type { DaemonTask } from "@app/daemon/lib/types";
import { suggestCommand } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import {
    type Domain,
    describeCondition,
    describeOrigin,
    describeVerdict,
    type HoldAction,
    type PowerMemory,
} from "@genesiscz/utils/power";
import type { PowerGateView } from "@genesiscz/utils/power/api";
import { moment, period } from "./log-view";

const WHEN_HELD: Record<HoldAction, string> = {
    defer: `the daemon asks again every ${POWER_RECHECK_MS / 60_000} minutes`,
    skip: "it is left out this time",
    refuse: "the command stops and says so (exit code 75)",
};

const DOMAIN_WORK: Record<Domain, string> = {
    dev: "checks on code",
    tooling: "background work",
};

export interface WorkExplained {
    title: string;
    explain: string | null;
    rows: Array<[label: string, text: string]>;
}

/** The verdict answers "if it started now"; that it waits is what the log says (`tickAnswers`). */
function nowText(gate: PowerGateView, isWaiting: boolean): string {
    if (!gate.verdict.run) {
        const because = gate.verdict.hold.reasons.join(" and ");
        return isWaiting ? `it waits, because ${because}` : `it would not start now, because ${because}`;
    }

    return gate.verdict.why.kind === "clear"
        ? "it may run"
        : `it may run (${describeVerdict(gate.verdict).replace(/^runs: /, "")})`;
}

function waitsText(gate: PowerGateView): string {
    if (gate.info.ungated !== null) {
        return `never: ${gate.info.ungated}`;
    }

    return gate.rule && gate.rule.holdWhen.length > 0
        ? gate.rule.holdWhen.map(describeCondition).join(", or ")
        : "never";
}

function waitingText({ info, rule }: PowerGateView): string {
    const text = WHEN_HELD[info.action];
    const waitsForPerson = info.action === "defer" && rule?.holdWhen.some((condition) => condition.inUse !== undefined);
    return waitsForPerson
        ? `${text}; after ${IN_USE_HOLD_LIMIT_MS / 3_600_000} hours it runs although somebody uses the Mac`
        : text;
}

function ruleText({ rule, info }: PowerGateView): string | null {
    if (!rule) {
        return null;
    }

    const what = rule.preset === null ? "its own conditions" : `preset "${rule.preset}"`;
    if (rule.origin.kind === "domain") {
        return `${what}, your default for ${DOMAIN_WORK[rule.origin.domain]}`;
    }

    return rule.origin.key === info.id ? what : `${what}, ${describeOrigin(rule.origin)}`;
}

function lastText(memory: PowerMemory["gates"][string] | undefined, now: number): string {
    if (memory?.held) {
        return `since ${moment(memory.held.since, now)}, because ${memory.held.because}`;
    }

    return memory?.last ? `${period(memory.last, now)}, because ${memory.last.because}` : "not since the log began";
}

/** One gate in words: what it does, how often, what it waits for, and how to change that. */
export function explainGate(input: {
    gate: PowerGateView;
    task: DaemonTask | undefined;
    memory: PowerMemory;
    now: number;
    /** No other gate has this title, so a command can use it. */
    isOnly: boolean;
}): WorkExplained {
    const { gate, task } = input;
    const { info } = gate;
    const rule = ruleText(gate);
    const canWait = info.ungated === null;
    return {
        title: info.title,
        explain: info.explain ?? task?.description ?? null,
        rows: [
            ["Name inside", info.id],
            ...(task
                ? [["Runs", `${task.every}${task.enabled ? "" : " (switched off)"}`] satisfies [string, string]]
                : []),
            ...(info.runs ? [["Runs", info.runs] satisfies [string, string]] : []),
            ["Now", nowText(gate, input.memory.gates[info.id]?.held != null)],
            ["Waits when", waitsText(gate)],
            ...(rule ? [["Rule", rule] satisfies [string, string]] : []),
            ...(canWait && gate.rule?.holdWhen.length
                ? [["When it waits", waitingText(gate)] satisfies [string, string]]
                : []),
            ...(info.domain === "tooling" && canWait
                ? [["Last waited", lastText(input.memory.gates[info.id], input.now)] satisfies [string, string]]
                : []),
            ...(canWait
                ? [
                      [
                          "Change it",
                          suggestCommand(toolCommand("power"), {
                              replaceCommand: [
                                  "rules",
                                  "set",
                                  input.isOnly && info.title !== info.member ? info.title : info.id,
                                  "<preset|off|inherit>",
                              ],
                          }),
                      ] satisfies [string, string],
                  ]
                : []),
        ],
    };
}
