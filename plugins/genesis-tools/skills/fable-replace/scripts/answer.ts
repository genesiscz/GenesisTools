/**
 * fable-replace — THE SHORT ANSWER. What a caller needs to go on after a run: where the change landed, what the tool
 * did beyond the request, what looks wrong, and how to undo it. One edit that landed answers in under 300 characters;
 * the full report (RunReportJson) stays one flag away.
 */

import * as path from "node:path";
import type { AfterWriteChecks } from "./checks/run-checks";
import type { CheckNote, TestCheckResult } from "./checks/types";
import type { RunReportJson } from "./types";

type FileJson = RunReportJson["files"][number];

/** A list longer than this ends with a count: a sweep over 200 files needs no 200 lines of confirmation. */
const MAX_LINES = 40;
/** How many type errors or failed tests are written out. */
const MAX_DEFECTS = 10;

export interface ShortAnswer {
    v: 1;
    ok: boolean;
    /** Only on a failure: 1 a miss and nothing written, 2 refused, 3 written but a check failed. */
    exitCode?: 1 | 2 | 3;
    dryRun?: true;
    /** One line per file: "src/a.ts:12,40-44 +6 -2". */
    wrote?: string[];
    /** The same lines of a dry run, which wrote nothing. */
    would?: string[];
    /** One line per op or post-condition that stopped the run, with the reason. */
    missed?: string[];
    changes?: string[];
    warnings?: string[];
    types?: string | string[];
    tests?: string | { failed: TestCheckResult["failed"] };
    verify?: string | { status: string; output: string[]; outputFile?: string };
    /** Diff text by file, when the call asked for it. */
    diffs?: Record<string, string>;
    /** The hash a rewrite sends back as expectSha256, by file: from a dry run, or from a rewrite that missed. */
    sha256?: Record<string, string>;
    pasted?: { file: string; mode: string; from: string; lines: string; sha256: string }[];
    /** Of answered merge conflicts: the lines that no answer kept, and the ids still open. */
    lost?: { id: string; side: "ours" | "theirs"; lines: string[] }[];
    /** Closing lines written once more between two sides that share them. */
    joined?: { id: string; lines: string[] }[];
    open?: string[];
    /** Hand this back as `undo` to take the whole run back. */
    undo?: string;
    /** The saved input of a run that wrote nothing. */
    retry?: string;
    error?: string;
}

const capped = (lines: string[], max = MAX_LINES): string[] =>
    lines.length <= max ? lines : [...lines.slice(0, max), `and ${lines.length - max} more`];

const fileLine = ({ file, renamedTo, action, changedLines, diffStat, ops }: FileJson): string => {
    const name = renamedTo === undefined ? file : `${file} → ${renamedTo}`;
    const stat = diffStat === undefined ? "" : ` +${diffStat.added} -${diffStat.removed}`;
    if (action === "created" || action === "deleted") {
        return `${name} ${action}${stat}`;
    }

    // On the line itself, because a script often prints no more than what was written.
    const look = ops.some((op) => op.warning !== undefined) ? " ⚠️ see warnings" : "";
    return `${name}${changedLines === undefined || changedLines === "" ? "" : `:${changedLines}`}${stat}${look}`;
};

const noteLine = ({ file, line, text }: CheckNote): string => `${file}${line === undefined ? "" : `:${line}`} ${text}`;

const missedLines = (files: FileJson[]): string[] =>
    files.flatMap((entry) => [
        ...(entry.reason === undefined ? [] : [`${entry.file}: ${entry.reason}`]),
        ...entry.ops
            .filter((op) => op.status === "MISS")
            .map((op) => {
                const place = op.place === undefined ? "" : `${op.place} `;
                const what = op.noop ? "found, but the edit changes nothing: " : "";
                return `${entry.file}: ${place}${op.desc}: ${what}${op.reason ?? "no reason given"}`;
            }),
        ...entry.postConditionFailures.map((failure) => `${entry.file}: ${failure}`),
    ]);

const typesAnswer = ({ types, typeErrors }: AfterWriteChecks): string | string[] | undefined => {
    const errors = typeErrors.map(({ file, line, code, text }) => `${file}:${line} ${code} ${text}`);
    if (errors.length > 0) {
        return capped(errors, MAX_DEFECTS);
    }

    if (types.unknown !== undefined) {
        return `unknown: ${types.unknown}`;
    }

    if (types.ran.length === 0) {
        return undefined;
    }

    const old = types.first ? types.added.length : types.known;
    return old > 0 ? `no new errors (${old} old)` : "no errors";
};

const testsAnswer = ({ tests }: AfterWriteChecks): ShortAnswer["tests"] => {
    if (tests.failed.length > 0) {
        return { failed: tests.failed.slice(0, MAX_DEFECTS) };
    }

    if (tests.unknown !== undefined) {
        return `unknown: ${tests.unknown}`;
    }

    return `${tests.passed === undefined ? "passed" : `${tests.passed} passed`} in ${tests.files.length} file(s)`;
};

const verifyAnswer = (verify: NonNullable<RunReportJson["verify"]>): NonNullable<ShortAnswer["verify"]> => {
    if (verify.status === "pass") {
        return verify.control === "caught" ? "pass, control caught" : "pass";
    }

    return {
        status: verify.control === "missed" ? `${verify.status}, control missed` : verify.status,
        output: verify.shown,
        ...(verify.outputFile === undefined ? {} : { outputFile: verify.outputFile }),
    };
};

const present = <T extends object>(value: T): T | undefined => (Object.keys(value).length > 0 ? value : undefined);

/** The id `undo` takes: the name of the backup folder of the run. */
export const undoId = (backupDir: string): string => path.basename(backupDir);

export const shortAnswer = (report: RunReportJson): ShortAnswer => {
    const landed = new Set(report.written);
    const changed = report.files.filter(
        (entry) =>
            (report.dryRun ? entry.diffStat !== undefined || entry.renamedTo !== undefined : false) ||
            landed.has(entry.renamedTo ?? entry.file)
    );
    const lines = capped(changed.map(fileLine));
    const missed = missedLines(report.files);
    const sha256: Record<string, string> = {};
    const diffs: Record<string, string> = {};
    for (const entry of report.files) {
        const hash =
            entry.ops.find((op) => op.currentSha256 !== undefined)?.currentSha256 ??
            (report.dryRun && entry.ops.some((op) => op.desc.startsWith("rewrite")) ? entry.sha256Before : undefined);
        if (hash !== undefined) {
            sha256[entry.file] = hash;
        }

        if (entry.diff !== undefined) {
            diffs[entry.file] = entry.diff;
        }
    }

    const pasted = report.files.flatMap((entry) =>
        entry.ops.flatMap(({ pasted: block }) =>
            block === undefined ? [] : [{ file: entry.renamedTo ?? entry.file, ...block, lines: block.lines.join("-") }]
        )
    );
    const answer: ShortAnswer = {
        v: 1,
        ok: report.ok,
        exitCode: report.exitCode === 0 ? undefined : report.exitCode,
        dryRun: report.dryRun ? true : undefined,
        wrote: report.dryRun || lines.length === 0 ? undefined : lines,
        would: report.dryRun && lines.length > 0 ? lines : undefined,
        missed: missed.length > 0 ? capped(missed) : undefined,
        changes: report.changes === undefined ? undefined : capped(report.changes.map(noteLine)),
        warnings: report.warnings === undefined ? undefined : capped(report.warnings),
        types: report.checks === undefined ? undefined : typesAnswer(report.checks),
        tests: report.checks === undefined ? undefined : testsAnswer(report.checks),
        verify: report.verify === undefined ? undefined : verifyAnswer(report.verify),
        diffs: present(diffs),
        sha256: present(sha256),
        pasted: pasted.length > 0 ? pasted : undefined,
        lost: report.conflicts?.lost.length ? report.conflicts.lost : undefined,
        joined: report.conflicts?.joined.length ? report.conflicts.joined : undefined,
        open: report.conflicts?.open.length ? report.conflicts.open : undefined,
        undo: report.backupDir === undefined ? undefined : undoId(report.backupDir),
        retry: report.retry?.file,
        // The missed lines carry the reasons already; a message without them is the only word on a refusal.
        error: missed.length > 0 && report.exitCode !== 3 ? undefined : report.error,
    };
    return Object.fromEntries(Object.entries(answer).filter(([, field]) => field !== undefined)) as typeof answer;
};
