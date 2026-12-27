import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ShellViolation } from "@genesiscz/utils/shell/rules/types";
import type { HarnessName } from "./config";
import { hookDiag } from "./log";
import { HARNESS_HOOK_FACTS } from "./payload";
import { COPY_DAYS, type CopyPlan, checkOverwrites, describePlan } from "./revert-copies";

/** A violation after a look at this machine: the files a revert writes over, the options of the agent's shell. */
export interface Inspected {
    violation: ShellViolation;
    /** Copies the hook must make before the command may run. */
    plan?: CopyPlan;
}

/** Whether `~/.zshenv` turns on word splitting for the shells of a harness that sets one of `markers`. */
export function zshenvSplitsWords(text: string, markers: readonly string[]): boolean {
    // The conditions of the `if` blocks around the current line; an `else` branch says nothing certain.
    const open: string[] = [];

    for (const line of text.split("\n").map((raw) => raw.trim())) {
        if (/^if\b/.test(line)) {
            if (!/\bfi\b/.test(line)) {
                open.push(line);
            }
        } else if (/^(?:elif|else)\b/.test(line)) {
            open[open.length - 1] = line;
        } else if (/^fi\b/.test(line)) {
            open.pop();
        } else if (/^setopt\s[^#;]*\bsh_?word_?split\b/i.test(line)) {
            // A negated test (`-z`, `!`) names the marker for the shells it is not set in.
            const applies = (condition: string) =>
                !/-z\b|!/.test(condition) && markers.some((marker) => new RegExp(`\\b${marker}\\b`).test(condition));

            if (open.every(applies)) {
                return true;
            }
        }
    }

    return false;
}

/** Whether an unquoted `$list` splits in the zsh this harness runs commands in, as the user's `~/.zshenv` sets it. */
export function shellSplitsWords(harness: HarnessName, folder = homedir()): boolean {
    try {
        return zshenvSplitsWords(
            readFileSync(join(folder, ".zshenv"), "utf8"),
            HARNESS_HOOK_FACTS[harness].shellMarkers
        );
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            hookDiag("Could not read .zshenv", { err });
        }

        return false;
    }
}

function inspectOverwrites(violation: ShellViolation): Inspected | null {
    const check = checkOverwrites(violation.overwrites ?? []);

    if (check.kind === "clean") {
        return null;
    }

    if (check.kind === "unsure") {
        return { violation: { ...violation, detail: check.reason } };
    }

    const { suggestion: _stashInstead, ...rest } = violation;
    return {
        violation: {
            ...rest,
            severity: "context",
            title: "this overwrites uncommitted work; the hook copied it aside first",
            why:
                "The files named above had changes that no commit holds. The command runs as you wrote it, and the copy " +
                `is the only other place with that work. It stays for ${COPY_DAYS} days. Copy a file back if you still need it.`,
            detail: describePlan(check.plan),
        },
        plan: check.plan,
    };
}

/**
 * What a rule could not know from the command alone. Null when the look shows no problem. It reads only, so the hook
 * and `rules test` share it.
 */
export function inspectViolation(violation: ShellViolation, harness: HarnessName): Inspected | null {
    if (violation.overwrites) {
        return inspectOverwrites(violation);
    }

    if (violation.ruleId === "zsh-word-split" && shellSplitsWords(harness)) {
        return null;
    }

    return { violation };
}
