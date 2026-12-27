import { type HooksConfig, loadHooksConfig } from "@app/agents/lib/hooks/config";
import { guardRules } from "@app/agents/lib/hooks/custom-rules";
import { guardCommand } from "@app/agents/lib/hooks/guard";
import type { CommandGuard } from "@app/ai-proxy/lib/providers/codex/exec/types";
import { env } from "@genesiscz/utils/env";
import type { ShellRule } from "@genesiscz/utils/shell/rules/types";

const ALLOW_ALL: CommandGuard = { check: () => ({ outcome: "allow" }) };

/**
 * The shell guard of `tools agents hooks`, for the commands an `exec` script runs. Claude Code's PreToolUse hook sees
 * only the runner's own command, so each nested `cmd` goes through the same evaluator, config and custom rules here.
 * A block is a deny the script sees; a warn runs the command and rides along; context notes are left out, because
 * the hook caps them per session and the runner has no session counter.
 */
export async function shellGuard(
    options: { config?: HooksConfig; rules?: readonly ShellRule[]; model?: string } = {}
): Promise<CommandGuard> {
    if (env.agents.areHooksDisabled()) {
        return ALLOW_ALL;
    }

    const config = options.config ?? loadHooksConfig();

    if (!config.guard.enabled || config.shadow) {
        return ALLOW_ALL;
    }

    // Without the model an `allow` is only lost (one note more), but a stricter outcome would be skipped in silence.
    const stricter = Object.values(config.guard.models).some((byRule) =>
        Object.values(byRule).some((outcome) => outcome !== "allow")
    );

    if (!options.model && stricter) {
        throw new Error("exec: the shell guard requires the session model when a model rule warns or blocks");
    }

    const rules = options.rules ?? (await guardRules(config)).rules;

    return {
        check(cmd, cwd) {
            const verdict = guardCommand(cmd, config, { harness: "claude", cwd, rules, model: options.model });

            if (verdict.outcome === "block" || verdict.outcome === "warn") {
                return { outcome: verdict.outcome, message: verdict.message, rules: verdict.tags };
            }

            // The one note a script must see: where the hook put the work this command overwrites.
            if (verdict.copiedTo) {
                return { outcome: "warn", message: verdict.message, rules: verdict.tags };
            }

            return { outcome: "allow" };
        },
    };
}
