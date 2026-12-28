import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ShellViolation } from "@genesiscz/utils/shell/rules/types";
import { scanShell } from "@genesiscz/utils/shell/scan";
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

/** An option change that can leave `SH_WORD_SPLIT` off again. `emulate -L zsh` is local to its function. */
const STOPS_SPLITTING =
    /\bunsetopt\b[^;&|]*\bsh_?word_?split\b|\bsetopt\b[^;&|]*\bno_?sh_?word_?split\b|\bset\s+\+o\s+sh_?word_?split\b|\bemulate\s+(?!-\S*L)(?:-\S+\s+)*zsh\b/i;

/** True or false when the harness's variables alone decide the test, null when anything else takes part. */
function conditionTruth(line: string, markers: readonly string[]): boolean | null {
    const test = line
        .replace(/^if\s+/, "")
        .replace(/;\s*then\b.*$/, "")
        .replace(/\[\[|\]\]|(?<=^|\s)(?:\[|\]|test)(?=\s|;|$)/g, " ");

    // With both operators the grouping decides, and this does not read it.
    if (/[()]/.test(test) || (/\|\|/.test(test) && /&&/.test(test))) {
        return null;
    }

    const atom = (text: string): boolean | null => {
        const found = /^-([nz])\s+"?\$\{?([A-Za-z_]\w*)(?::-)?\}?"?$/.exec(text.trim());
        return found && markers.includes(found[2]) ? found[1] === "n" : null;
    };

    if (test.includes("||")) {
        const values = test.split("||").map(atom);
        return values.includes(true) ? true : values.includes(null) ? null : false;
    }

    const values = test.split("&&").map(atom);
    return values.includes(false) ? false : values.includes(null) ? null : true;
}

/** Whether `~/.zshenv` leaves word splitting on for the shells of a harness that sets one of `markers`. */
export function zshenvSplitsWords(text: string, markers: readonly string[]): boolean {
    // The truth of the `if` blocks around the current line; an `elif` or `else` branch says nothing certain.
    const open: Array<boolean | null> = [];
    let splits = false;

    for (const line of text.split("\n").map((raw) => raw.replace(/(^|\s)#.*$/, "$1").trim())) {
        if (/^if\b/.test(line) && !/\bfi\b/.test(line)) {
            open.push(conditionTruth(line, markers));
        } else if (/^(?:elif|else)\b/.test(line)) {
            open[open.length - 1] = null;
        } else if (/^fi\b/.test(line)) {
            open.pop();
        }

        // A later change wins. Turning it on needs a sure block, turning it off only a block that may run.
        if (STOPS_SPLITTING.test(line)) {
            splits &&= open.includes(false);
        } else if (/^setopt\s[^;]*\bsh_?word_?split\b/i.test(line)) {
            splits ||= open.every((truth) => truth === true);
        }
    }

    return splits;
}

/** Whether the command itself turns word splitting off, in the shell or in a body it runs. */
function stopsSplitting(command: string): boolean {
    return scanShell(command).units.some((unit) => unit.some((statement) => STOPS_SPLITTING.test(statement.text)));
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
export function inspectViolation(
    violation: ShellViolation,
    { harness, command, home }: { harness: HarnessName; command: string; home?: string }
): Inspected | null {
    if (violation.overwrites) {
        return inspectOverwrites(violation);
    }

    if (violation.ruleId === "zsh-word-split" && shellSplitsWords(harness, home) && !stopsSplitting(command)) {
        return null;
    }

    return { violation };
}
