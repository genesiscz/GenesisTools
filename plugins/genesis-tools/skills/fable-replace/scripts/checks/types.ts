/**
 * The checks of one run. The checks before the write see every file as the ops leave it and may hand back a better
 * version of it (a formatted one, one with its import line); the checks after the write only report.
 */

/** One file of the set between the plan and the write. */
export interface PlannedFile {
    /** The path as the request names it, for messages. */
    file: string;
    /** The absolute path it will be written to (the new path of a renamed file). */
    abs: string;
    /** Its content before this run; null for a file that this run creates. */
    before: string | null;
    /** Its content after the ops, and after the checks that ran earlier. */
    after: string;
    /** The content before is in another format or holds conflict markers, so it excuses no broken data. */
    judgedAlone?: true;
}

export interface CheckInput {
    cwd: string;
    files: PlannedFile[];
    /** Epoch ms. A file that a check has not reached by then stays as given and is named as unknown. */
    deadline?: number;
}

/** One line the caller reads: something the tool did that the request did not say, or something that looks wrong. */
export interface CheckNote {
    file: string;
    /** 1-based, in the content after the run. */
    line?: number;
    text: string;
}

export interface PrewriteResult {
    /** New content by absolute path, only for a file that this check changed. */
    contents: Map<string, string>;
    /** What this check changed: "added import { SafeJSON } from "@genesiscz/utils/json"". */
    changes: CheckNote[];
    /** What the caller should look at: two exporters of one name, a torn doc comment. */
    warnings: CheckNote[];
}

/** One type error, as the compiler prints it. */
export interface TypeProblem {
    file: string;
    line: number;
    code: string;
    text: string;
    /** True when the tsconfig of this error had no earlier record, so an old error cannot be told from a new one. */
    noBaseline?: true;
}

export interface TypeCheckResult {
    /** The command and the tsconfig it ran on; empty when nothing had to run. */
    ran: string[];
    /** Errors that the last recorded check of the same tsconfig did not have. */
    added: TypeProblem[];
    /** How many errors were there at that check already. */
    known: number;
    /** True when a tsconfig had no earlier record to compare with, so `added` holds every error of it. */
    first?: true;
    /** Set when no verdict exists: no compiler, no tsconfig, a timeout. Never read it as "no errors". */
    unknown?: string;
}

export interface TestCheckResult {
    ran?: string;
    files: string[];
    passed?: number;
    failed: { name: string; detail: string }[];
    /** Set when no verdict exists: no test script, no linked test file, a timeout. */
    unknown?: string;
}

export interface AfterWriteInput {
    cwd: string;
    /** Absolute paths that this run wrote, created or deleted. */
    written: string[];
    timeoutMs?: number;
}
