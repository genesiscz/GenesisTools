/**
 * fable-replace — verified, transactional batch editing utilities.
 *
 * This file is the BARREL. One import line still gets you everything:
 *
 *   import { run, renameSymbolAcross } from "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/replace-utils";
 *
 * The implementation is split by concern, so you can read the 200 lines that
 * matter instead of all 1400. What is where:
 *
 *   types.ts               every op / edit / result shape. The vocabulary.
 *   edit-one-file.ts       ops that transform ONE file's text: literal, regex,
 *                          deleteBlock/replaceBlock, insert, fuzzy, applyOps.
 *   comments.ts            comment and line sweeps: scanComments, dropComments
 *                          (comment goes, code on the line stays), deleteLines
 *                          (whole line goes).
 *   rename-symbols.ts      cross-file identifier renames: renameSymbolAcross,
 *                          renameSymbol, sameOpsAcross.
 *   sweep-many-files.ts    the runner: run(), pre-flight guards, transaction,
 *                          verifyCommand, dry-run diff.
 *   backup-and-rollback.ts backupDir snapshots, drift-aware rollback().
 *   recon.ts               grepPreview — look before you declare an op; recon()
 *                          returns the files that name a symbol as one report.
 *   rename-module.ts       renameModuleSymbol: a symbol, its module file and every
 *                          import of it as one set of edits (git mv, full diffs).
 *   report-json.ts         the JSON doors: editsFromJson (FileEdit[] from data, the
 *                          short form of request.ts included) and reportToJson
 *                          (one RunReportJson for a caller).
 *   answer.ts              shortAnswer: a run report as the few lines a caller needs.
 *   checks/                what `check` runs: import lines, format, data syntax and
 *                          leftovers before the write; types and tests after it.
 *   temporary.ts           runTemporarily (edit, run, put back) and prove (a test
 *                          fails without the change and passes with it).
 *   conflicts.ts           listConflicts and resolveConflicts for an open merge.
 *   internal.ts            private helpers. Nothing to see.
 *
 * Design contract (the reason this exists instead of sed):
 *  - Every operation is VERIFIED: a literal op with the default `count: 1` requires
 *    the needle EXACTLY once; regex ops can pin an expected match count; block ops
 *    require both anchors. Anything that does not hold is a MISS, never a silent
 *    no-op.
 *  - The batch is TRANSACTIONAL: everything is applied in memory and checked first
 *    (including that every edited script still parses). A single required MISS
 *    aborts the whole run and writes nothing.
 *  - `dryRun` prints diffs and writes nothing.
 *  - `backupDir` snapshots originals + a manifest before writing; `rollback(dir)`
 *    restores byte-for-byte and refuses to clobber anything edited since.
 *
 * Runtime: bun (TypeScript directly). No dependencies outside node builtins.
 */

export type { ShortAnswer } from "./answer";
export { shortAnswer, undoId } from "./answer";
export type { ScratchContext } from "./backup-and-rollback";
export {
    backupDirInUse,
    markChangedDuringVerify,
    pruneScratch,
    recordCreatedDirs,
    recordGitMove,
    recordPostWriteHashes,
    removeEmptyDir,
    rollback,
    scratchDir,
    scratchHarnessSession,
    scratchRoot,
    scratchSessionKey,
    sessionScratchRoot,
    writeBackup,
} from "./backup-and-rollback";
export type { AfterWriteChecks, CheckLevel } from "./checks/run-checks";
export type { CheckNote } from "./checks/types";
export { applyDeleteLines, applyDropComments, deleteLines, dropComments, removeSpans, scanComments } from "./comments";
export type { Conflict, ConflictChoice, ConflictList } from "./conflicts";
export { listConflicts, resolveConflicts } from "./conflicts";
export { all, applyOps, drop, dropJsdocStarting, fuzzyWhitespaceRegex, maybe, nearestHint } from "./edit-one-file";
export { changedOnDisk, countOccurrences, FableReplaceError, nthIndexOf } from "./internal";
export type { ExpandMovesOptions, LocatedBlock, MoveAnchor, MoveSpec } from "./move-blocks";
export type { LeftoverReport } from "./recon";
export {
    countMatches,
    findFiles,
    grepPreview,
    leftovers,
    listFiles,
    recon,
    reconParamsFromJson,
    shadowedFiles,
} from "./recon";
export type { RenameModuleSymbolParams } from "./rename-module";
export { renameModuleParamsFromJson, renameModuleSymbol } from "./rename-module";
export { renameSymbol, renameSymbolAcross, sameOpsAcross } from "./rename-symbols";
export type { EditRequest } from "./report-json";
export { editsFromJson, placesFromJson, reportToJson, requestFromJson } from "./report-json";
export type { ParseSpecParams } from "./spec";
export { parseSpec } from "./spec";
export type { ExternalParseError } from "./sweep-many-files";
export {
    externalParseError,
    looksGenerated,
    mergeFileEdits,
    run,
    simpleDiff,
} from "./sweep-many-files";
export type { BlockedFile, ProofResult, TemporaryResult } from "./temporary";
export { prove, restorePending, runTemporarily } from "./temporary";
export * from "./types";
export type { RunVerifyControlParams, VerifyControlRun } from "./verify-command";
export {
    checkVerifyCommand,
    runVerifyCommand,
    runVerifyControl,
    TS_VERIFY_CONTROL,
    trimOutput,
    verifyUnknownReason,
} from "./verify-command";
