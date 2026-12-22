/**
 * The checks of one run, in the order that makes each one see what the next one needs: the data syntax of what the ops
 * wrote, then the import lines the new text needs, then the format, and last the leftovers on the lines that will land.
 * A check that breaks never stops the run and never reads as a clean one: it becomes a warning that names it.
 */

import * as path from "node:path";
import { findAccidents } from "./accidents";
import { dataSyntaxError } from "./data-syntax";
import { formatFiles } from "./format";
import { fixImports } from "./imports";
import { runLinkedTests } from "./linked-tests";
import { checkTypes, realPath } from "./type-errors";
import type {
    AfterWriteInput,
    CheckInput,
    CheckNote,
    PlannedFile,
    TestCheckResult,
    TypeCheckResult,
    TypeProblem,
} from "./types";

/**
 * `none`, the default everywhere, writes the caller's bytes and runs no command. `fast` adds the imports (a search
 * of the repository) and the format (Biome) before the write; `full` adds the type check and the linked tests after it.
 */
export type CheckLevel = "none" | "fast" | "full";

export interface PrewriteChecks {
    /** New content by absolute path, only for a file that a check changed. */
    contents: Map<string, string>;
    changes: CheckNote[];
    warnings: CheckNote[];
    /** A data file that parsed before the ops and does not parse after them: the run must not write. */
    refusals: CheckNote[];
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Why a data file may not be written, or null. A file that was already broken is not this run's fault. */
const brokenData = (planned: PlannedFile): string | null => {
    const after = dataSyntaxError(planned.abs, planned.after);
    const prior = planned.judgedAlone ? null : planned.before;
    if (after === null || (prior !== null && dataSyntaxError(planned.abs, prior) !== null)) {
        return null;
    }

    if (planned.before === null) {
        return `the created content does not parse: ${after}`;
    }

    return prior === null
        ? `the new content does not parse: ${after}`
        : `it parsed before this run and does not parse after it: ${after}`;
};

/** `rewrite: false` keeps to what this process can tell by itself: broken data and leftovers. No content changes. */
export const prewriteChecks = async ({
    rewrite,
    ...input
}: CheckInput & { rewrite: boolean }): Promise<PrewriteChecks> => {
    const result: PrewriteChecks = { contents: new Map(), changes: [], warnings: [], refusals: [] };
    let files = input.files;
    const unchecked = (what: string, err: unknown): void => {
        result.warnings.push({ file: files[0]?.file ?? input.cwd, text: `${what} not checked: ${errorText(err)}` });
    };

    for (const planned of files) {
        try {
            const reason = brokenData(planned);
            if (reason !== null) {
                result.refusals.push({ file: planned.file, text: reason });
            }
        } catch (err) {
            unchecked("data syntax", err);
        }
    }

    if (result.refusals.length > 0) {
        return result;
    }

    const rewrites = [
        { what: "imports", check: fixImports },
        { what: "format", check: formatFiles },
    ];
    for (const { what, check } of rewrite ? rewrites : []) {
        try {
            const outcome = await check({ cwd: input.cwd, files, deadline: input.deadline });
            result.changes.push(...outcome.changes);
            result.warnings.push(...outcome.warnings);
            for (const [abs, content] of outcome.contents) {
                result.contents.set(abs, content);
            }

            files = files.map((planned) => ({ ...planned, after: outcome.contents.get(planned.abs) ?? planned.after }));
        } catch (err) {
            unchecked(what, err);
        }
    }

    try {
        result.warnings.push(...findAccidents({ cwd: input.cwd, files }));
    } catch (err) {
        unchecked("leftovers", err);
    }

    return result;
};

export interface AfterWriteChecks {
    types: TypeCheckResult;
    tests: TestCheckResult;
    /**
     * The type errors this run answers for: every added one, and on the first check of a tsconfig, where nothing tells
     * an old error from a new one, only those in a file the run wrote.
     */
    typeErrors: TypeProblem[];
    /** True when one of the two found a defect. A check without a verdict is none, and its `unknown` says so. */
    failed: boolean;
}

/** With a `deadline` (epoch ms) both checks share the time that is left; the one it cuts short answers `unknown`. */
export const afterWriteChecks = async ({
    deadline,
    ...input
}: AfterWriteInput & { deadline?: number }): Promise<AfterWriteChecks> => {
    const limit = (): { timeoutMs?: number } =>
        deadline === undefined ? {} : { timeoutMs: Math.max(0, deadline - Date.now()) };
    const types = await checkTypes({ ...input, ...limit() }).catch(
        (err): TypeCheckResult => ({ ran: [], added: [], known: 0, unknown: errorText(err) })
    );
    const tests = await runLinkedTests({ ...input, ...limit() }).catch(
        (err): TestCheckResult => ({ files: [], failed: [], unknown: errorText(err) })
    );
    const written = new Set(input.written.map(realPath));
    // Per tsconfig: a project with no record must not hide the new errors of one that has a record.
    const typeErrors = types.added.filter(
        (problem) => !problem.noBaseline || written.has(realPath(path.resolve(input.cwd, problem.file)))
    );
    return { types, tests, typeErrors, failed: typeErrors.length > 0 || tests.failed.length > 0 };
};
