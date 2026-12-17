import { logger } from "@genesiscz/utils/logger";
import {
    CONDITION_KEYS,
    CONDITIONS,
    type ConditionKey,
    DOMAINS,
    type PowerCondition,
    parseConditionText,
} from "@genesiscz/utils/power";
import { type PolicyOpInput, type PowerAssume, type PowerView, parseAssume } from "@genesiscz/utils/power/api";
import * as p from "@genesiscz/utils/prompts/p";
import pc from "picocolors";
import { ruleSetOp } from "./args";
import { CLI_BY, type PowerCli } from "./context";
import { heldGates, presetText, ruleText, savedStatus } from "./format";
import { renderGateTable } from "./render";

const { log } = logger.scoped("power");

type Action = "domain" | "gate" | "preset" | "remove" | "preview" | "done";

/** One answer of the editor: `back` returns to the menu without a change. */
const BACK = "back" as const;

function presetChoices(view: PowerView): Array<{ value: string; label: string; hint?: string }> {
    return [
        ...view.presets.map((preset) => ({
            value: preset.name,
            label: preset.name,
            hint: presetText(preset.def),
        })),
        { value: "inherit", label: "inherit", hint: "drop the entry: the next rule up decides" },
    ];
}

async function apply(cli: PowerCli, op: PolicyOpInput): Promise<void> {
    try {
        const view = await cli.methods.apply({ ops: [op], by: CLI_BY });
        log.debug({ op }, "power: rules changed in the editor");
        p.log.success(`Saved. ${savedStatus(view)}`);
    } catch (err) {
        log.debug({ err, op }, "power: the editor's change was refused");
        p.log.error(err instanceof Error ? err.message : String(err));
    }
}

async function editDomain(cli: PowerCli, view: PowerView): Promise<void> {
    const domain = await p.select({
        message: "Which domain?",
        options: DOMAINS.map((name) => ({
            value: name,
            label: name,
            hint: `now: ${view.policy[name].preset ?? "no default"}`,
        })),
        cancel: "back",
    });
    if (p.isCancel(domain)) {
        return;
    }

    const value = await p.select({
        message: `Default preset of ${domain}`,
        options: presetChoices(view),
        cancel: "back",
    });
    if (p.isCancel(value)) {
        return;
    }

    const op = ruleSetOp(domain, value);
    if (!op.ok) {
        p.log.error(op.message);
        return;
    }

    await apply(cli, op.value);
}

async function editGate(cli: PowerCli, view: PowerView): Promise<void> {
    const gates = view.gates.filter((gate) => gate.info.ungated === null);
    const target = await p.select({
        message: "Which gate?",
        options: [
            ...gates.map((gate) => ({ value: gate.info.id, label: gate.info.id, hint: ruleText(gate) })),
            { value: "", label: "a pattern…", hint: "pre-push.guard.* covers every guard" },
        ],
        cancel: "back",
    });
    if (p.isCancel(target)) {
        return;
    }

    let key: string = target;
    if (key === "") {
        const typed = await p.text({
            message: "Pattern (<family>[.<prefix>].*)",
            placeholder: "pre-push.guard.*",
            cancel: "back",
        });
        if (p.isCancel(typed)) {
            return;
        }

        key = typed.trim();
    }

    const value = await p.select({ message: `Rule of ${key}`, options: presetChoices(view), cancel: "back" });
    if (p.isCancel(value)) {
        return;
    }

    const op = ruleSetOp(key, value);
    if (!op.ok) {
        p.log.error(op.message);
        return;
    }

    await apply(cli, op.value);
}

/** Asks the value of one condition key, in its CLI form (`below=40`, `draining`, `keep-awake-by=Amphetamine`). */
async function askValue(key: ConditionKey): Promise<string | typeof BACK> {
    const def = CONDITIONS[key];
    const input = def.input;
    if (input.kind === "flag") {
        return def.token;
    }

    if (input.kind === "enum") {
        const value = await p.select({
            message: def.label,
            options: input.values.map((v) => ({ value: v, label: v })),
            cancel: "back",
        });
        return p.isCancel(value) ? BACK : `${def.token}=${value}`;
    }

    if (input.kind === "boolean") {
        const value = await p.confirm({ message: `${def.label}?`, cancel: "back" });
        return p.isCancel(value) ? BACK : `${def.token}=${value ? "true" : "false"}`;
    }

    if (input.kind === "number") {
        const value = await p.text({
            message: `${def.label} (${input.unit}, ${input.min} to ${input.max})`,
            validate: (text) => {
                const n = Number(text);
                return Number.isFinite(n) && n >= input.min && n <= input.max ? undefined : "out of range";
            },
            cancel: "back",
        });
        return p.isCancel(value) ? BACK : `${def.token}=${value.trim()}`;
    }

    const value = await p.text({
        message: `${def.label} (app names, | between them)`,
        placeholder: "Amphetamine|caffeinate",
        cancel: "back",
    });
    return p.isCancel(value) ? BACK : `${def.token}=${value.trim()}`;
}

/** One AND-group: the keys, then a value for each; parsed through the CLI form, so the checks are the same. */
async function askCondition(): Promise<PowerCondition | typeof BACK> {
    const keys = await p.multiselect({
        message: "Hold when ALL of these are true",
        options: CONDITION_KEYS.map((key) => ({ value: key, label: CONDITIONS[key].label })),
        required: true,
        cancel: "back",
    });
    if (p.isCancel(keys)) {
        return BACK;
    }

    const parts: string[] = [];
    for (const key of keys) {
        const part = await askValue(key);
        if (part === BACK) {
            return BACK;
        }

        parts.push(part);
    }

    const parsed = parseConditionText(parts.join(","));
    if (!parsed.ok) {
        p.log.error(parsed.message);
        return BACK;
    }

    return parsed.condition;
}

async function editPreset(cli: PowerCli, view: PowerView): Promise<void> {
    const own = view.presets.filter((preset) => !preset.builtin);
    const picked = await p.select({
        message: "Which preset?",
        options: [
            { value: "", label: "a new preset…" },
            ...own.map((preset) => ({ value: preset.name, label: preset.name, hint: presetText(preset.def) })),
        ],
        cancel: "back",
    });
    if (p.isCancel(picked)) {
        return;
    }

    let name = picked;
    if (name === "") {
        const typed = await p.text({
            message: "Name (letters, digits, - and _)",
            placeholder: "battery-under-90",
            validate: (text) =>
                /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(text.trim()) ? undefined : "letters, digits, - and _",
            cancel: "back",
        });
        if (p.isCancel(typed)) {
            return;
        }

        name = typed.trim();
    }

    const existing = own.find((preset) => preset.name === name);
    const description = await p.text({
        message: "Description (optional)",
        initialValue: existing?.def.description ?? "",
        cancel: "back",
    });
    if (p.isCancel(description)) {
        return;
    }

    const holdWhen: PowerCondition[] = [];
    while (true) {
        const condition = await askCondition();
        if (condition === BACK) {
            return;
        }

        holdWhen.push(condition);
        const more = await p.confirm({ message: "Add another group (OR)?", initialValue: false, cancel: "back" });
        if (p.isCancel(more)) {
            return;
        }

        if (!more) {
            break;
        }
    }

    await apply(cli, {
        op: "put-preset",
        name,
        preset: { ...(description.trim() ? { description: description.trim() } : {}), holdWhen },
    });
}

async function removePreset(cli: PowerCli, view: PowerView): Promise<void> {
    const own = view.presets.filter((preset) => !preset.builtin);
    if (own.length === 0) {
        p.log.info("There is no preset of your own to remove.");
        return;
    }

    const name = await p.select({
        message: "Remove which preset?",
        options: own.map((preset) => ({
            value: preset.name,
            label: preset.name,
            hint: preset.usedBy.length > 0 ? `used by ${preset.usedBy.join(", ")}` : "unused",
        })),
        cancel: "back",
    });
    if (p.isCancel(name)) {
        return;
    }

    const users = own.find((preset) => preset.name === name)?.usedBy ?? [];
    let replaceWith: string | undefined;
    if (users.length > 0) {
        const replacement = await p.select({
            message: `${users.join(", ")} use it. Switch them to`,
            options: view.presets
                .filter((preset) => preset.name !== name)
                .map((preset) => ({ value: preset.name, label: preset.name })),
            cancel: "back",
        });
        if (p.isCancel(replacement)) {
            return;
        }

        replaceWith = replacement;
    }

    await apply(cli, { op: "remove-preset", name, ...(replaceWith ? { replaceWith } : {}) });
}

async function askAssume(current: PowerAssume | undefined): Promise<PowerAssume | undefined | typeof BACK> {
    const text = await p.text({
        message: "Assume (empty = the real reading)",
        placeholder: "battery,40,lid-closed,low-power,keep-awake=Amphetamine",
        cancel: "back",
    });
    if (p.isCancel(text)) {
        return BACK;
    }

    if (text.trim() === "") {
        return undefined;
    }

    const parsed = parseAssume(text);
    if (!parsed.ok) {
        p.log.error(parsed.message);
        return current;
    }

    return parsed.assume;
}

/** The TTY editor of `rules`: domain defaults, gates, presets, and a preview under an assumed power state. */
export async function runRulesEditor(cli: PowerCli): Promise<void> {
    let assume: PowerAssume | undefined;
    p.intro("Power rules");
    while (true) {
        const view = await cli.methods.view({ assume });
        const held = heldGates(view);
        p.log.info(
            `${view.assumed ? pc.yellow("assumed power: ") : ""}dev default: ${view.policy.dev.preset ?? "none"} · tooling default: ${view.policy.tooling.preset ?? "none"} · ${held.length} gates held`
        );
        for (const problem of view.problems) {
            p.log.warn(`${problem.path}: ${problem.message}`);
        }

        const action = await p.select<Action>({
            message: "What do you want to change?",
            options: [
                { value: "domain", label: "A domain default", hint: "dev, tooling" },
                { value: "gate", label: "One gate or a pattern" },
                { value: "preset", label: "Create or edit a preset" },
                { value: "remove", label: "Remove a preset" },
                { value: "preview", label: "Preview under an assumed power state", hint: "battery,40" },
                { value: "done", label: "Done" },
            ],
            cancel: "back",
        });
        if (p.isCancel(action) || action === "done") {
            break;
        }

        if (action === "domain") {
            await editDomain(cli, view);
        } else if (action === "gate") {
            await editGate(cli, view);
        } else if (action === "preset") {
            await editPreset(cli, view);
        } else if (action === "remove") {
            await removePreset(cli, view);
        } else {
            const next = await askAssume(assume);
            if (next !== BACK) {
                assume = next;
                const preview = await cli.methods.view({ assume });
                const previewHeld = heldGates(preview);
                p.log.info(`${previewHeld.length} gates held under this power state`);
                if (previewHeld.length > 0) {
                    renderGateTable(previewHeld);
                }
            }
        }
    }

    p.outro("Done");
}
