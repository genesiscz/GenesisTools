import { suggestCommand } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { CONDITION_KEYS, CONDITIONS } from "@genesiscz/utils/power";
import type { PowerGateView, PowerView } from "@genesiscz/utils/power/api";
import {
    createBoxTable,
    formatDotStatus,
    renderCliHeader,
    renderCliKeyRow,
    renderCliSection,
} from "@genesiscz/utils/table";
import pc from "picocolors";
import { heldGates, pauseLines, powerRows, presetText, ruleText } from "./format";

const TOOL = toolCommand("power");
const KEY_WIDTH = 12;

function suggest(words: string[]): string {
    return suggestCommand(TOOL, { replaceCommand: words });
}

function renderPower(view: PowerView): void {
    renderCliSection(view.assumed ? "Power (assumed)" : "Power now");
    for (const [key, value] of powerRows(view.read)) {
        renderCliKeyRow(key, value, KEY_WIDTH);
    }
}

function renderRulesState(view: PowerView): void {
    renderCliSection("Rules");
    renderCliKeyRow("dev", view.policy.dev.preset ?? "no default", KEY_WIDTH);
    renderCliKeyRow("tooling", view.policy.tooling.preset ?? "no default", KEY_WIDTH);
    const pauses = pauseLines(view.pauses);
    renderCliKeyRow("State", pauses.length === 0 ? "active" : pc.yellow(pauses.join("; ")), KEY_WIDTH);
    if (view.overrides.force) {
        renderCliKeyRow("Override", pc.yellow("GT_POWER=off: every gate runs"), KEY_WIDTH);
    }

    if (view.overrides.ci) {
        renderCliKeyRow("Override", pc.yellow("CI: every gate runs"), KEY_WIDTH);
    }
}

function renderProblems(view: PowerView): void {
    if (view.problems.length === 0) {
        return;
    }

    renderCliSection(`Problems (${view.problems.length} entries ignored)`);
    for (const problem of view.problems) {
        out.println(`  ${formatDotStatus("warn", problem.path)}  ${problem.message}`);
    }
}

/** "Published notes (daemon.share-md-auto-sync)": the name first, then what the config calls it. */
function workCell(gate: PowerGateView, held: boolean): string {
    const { id, title, member } = gate.info;
    const name = title === member ? id : title;
    return `${held ? pc.yellow(name) : name}${name === id ? "" : pc.dim(` (${id})`)}`;
}

/** WORK | RULE | DECISION, one row per gate. */
export function renderGateTable(gates: readonly PowerGateView[]): void {
    const table = createBoxTable(["WORK", "RULE", "DECISION"], { rowRules: false });
    for (const gate of gates) {
        const held = !gate.verdict.run;
        table.push([workCell(gate, held), pc.dim(ruleText(gate)), formatDotStatus(held ? "warn" : "ok", gate.summary)]);
    }

    out.println(table.toString());
}

/** Without a subcommand: power now, the rules' state, problems, and the work that the rules would not start now. */
export function renderStatus(view: PowerView): void {
    renderCliHeader("Battery and power rules", "power now, rules, what would wait");
    renderPower(view);
    renderRulesState(view);
    renderProblems(view);
    const held = heldGates(view);
    renderCliSection(`Would not start now (${held.length})`);
    if (held.length === 0) {
        out.println(`  ${formatDotStatus("ok", "everything may start")}`);
    } else {
        renderGateTable(held);
    }

    renderCliSection("Next");
    out.println(`  ${pc.dim("rules:")}   ${suggest(["rules"])}`);
    out.println(`  ${pc.dim("preview:")} ${suggest(["check", "--assume", "battery,40"])}`);
    out.println(`  ${pc.dim("waits:")}   ${suggest(["log"])}`);
    out.println(`  ${pc.dim("why:")}     ${suggest(["explain", "<name>"])}`);
    out.println(`  ${pc.dim("watch:")}   ${suggest(["monitor"])}`);
}

/** `check`: each gate's decision under the (assumed) reading. */
export function renderCheck(view: PowerView, gates: readonly PowerGateView[]): void {
    renderPower(view);
    renderRulesState(view);
    renderProblems(view);
    const held = gates.filter((gate) => !gate.verdict.run).length;
    renderCliSection(`Work (${gates.length}, ${held} would not start)`);
    renderGateTable(gates);
}

/** `rules` without a terminal: presets, domain defaults, every gate, and the commands that change them. */
export function renderRules(view: PowerView): void {
    renderCliHeader("Power rules", "presets, defaults, gates");
    renderRulesState(view);
    renderProblems(view);
    renderCliSection("Presets");
    const presets = createBoxTable(["PRESET", "HOLDS WHEN", "USED BY"], { rowRules: false });
    for (const preset of view.presets) {
        presets.push([
            preset.builtin ? pc.dim(preset.name) : preset.name,
            presetText(preset.def),
            preset.usedBy.length === 0 ? pc.dim("—") : preset.usedBy.join(", "),
        ]);
    }

    out.println(presets.toString());
    renderCliSection("Gates");
    renderGateTable(view.gates);
    renderCliSection("Change the rules");
    const lines: Array<[string, string[]]> = [
        ["domain default", ["rules", "set", "dev", "<preset|off|inherit>"]],
        ["one piece", ["rules", "set", "<name or gate id>", "<preset|off|inherit>"]],
        ["a pattern", ["rules", "set", "pre-push.guard.*", "<preset|off|inherit>"]],
        ["new preset", ["rules", "preset", "<name>", "--when", "on=battery,below=90", "--when", "below=30"]],
        ["remove", ["rules", "preset", "<name>", "--remove", "--replace-with", "<preset>"]],
        ["pause", ["pause", "2h", "--reason", "<why>"]],
    ];
    for (const [label, words] of lines) {
        out.println(`  ${pc.dim(label.padEnd(15))} ${suggest(words)}`);
    }

    const tokens = CONDITION_KEYS.map((key) => {
        const input = CONDITIONS[key].input;
        const shape =
            input.kind === "number"
                ? `=<${input.unit}>`
                : input.kind === "enum"
                  ? `=${input.values.join("|")}`
                  : input.kind === "names"
                    ? "=<app|app>"
                    : input.kind === "boolean"
                      ? "[=false]"
                      : "";
        return `${CONDITIONS[key].token}${shape}`;
    });
    out.println(`  ${pc.dim("conditions:".padEnd(15))} ${tokens.join(", ")}`);
}
