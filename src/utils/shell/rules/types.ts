import type { ShellScan } from "../scan";

export type { ShellScan };

/**
 * `block`: the call is denied. `context`: the call runs and the violation is injected as
 * additional context for the model. `warn`: the call runs and the user sees an advisory.
 * Per-harness and per-model config may move a rule between these; the rule's own severity
 * is the default.
 */
export type ShellSeverity = "block" | "context" | "warn";

/**
 * `misread`: the OUTPUT lies (an empty count, tail's exit code), and a long command
 * that trips it is cheaper to warn about than to re-run. `destructive`: work or data
 * is gone, so command length never buys a pass.
 */
export type ShellRuleKind = "misread" | "destructive";

/**
 * Files a command writes over, for a caller that may look at the disk. The rule only reads the command, so it says
 * where the files are, and the caller decides whether anything uncommitted is in them.
 */
export interface WorktreeOverwrite {
    /** The folder the paths are relative to; it exists. */
    folder: string;
    /** The files or folders as git takes them; null when only the shell knows them, so any file of the repository. */
    paths: string[] | null;
    /** The new content comes from a commit, so an untracked file at the same path is overwritten too. */
    fromRef: boolean;
    /** That commit as git takes it; "" when only the shell knows it. Absent for a revert from the index. */
    ref?: string;
    /** The index entries are replaced as well, and staged work goes with them. */
    resetsIndex: boolean;
}

export interface ShellMatch {
    /** The exact substring of the original command that tripped the rule. */
    matched: string;
    /** Offset of `matched` in the original command. */
    index: number;
    /** The caller's command, corrected, when that is safely derivable. */
    suggestion?: string;
    /** What this command reads wrong, in its own words, where the rule's why is general. */
    detail?: string;
    /** Every file the matched kind of statement writes over in this command. Absent when one cannot be placed. */
    overwrites?: WorktreeOverwrite[];
}

export interface ShellRule {
    /** Stable, kebab-case. Config keys and log fields use it. */
    id: string;
    kind: ShellRuleKind;
    /** One line: what the rule catches. */
    title: string;
    severity: ShellSeverity;
    /** WHY the shape yields a wrong answer, causally. */
    why: string;
    /** A concrete wrong command. */
    wrong: string;
    /** The corrected form of that same command. */
    right: string;
    /** The incident behind the rule and the corpus count that set its severity. */
    evidence?: string;
    detect(scan: ShellScan): ShellMatch | null;
}

export interface ShellViolation extends ShellMatch {
    ruleId: string;
    kind: ShellRuleKind;
    severity: ShellSeverity;
    title: string;
    why: string;
    wrong: string;
    right: string;
    evidence?: string;
}
