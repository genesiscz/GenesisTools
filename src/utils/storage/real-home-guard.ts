import { realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { isTestProcess, testProcessReason } from "@genesiscz/utils/test-process";

/**
 * Refuse, during `bun test`, to write anywhere under the user's REAL
 * `~/.genesis-tools`.
 *
 * This has now destroyed real user data twice. PR #177: a leaked mock emptied
 * `~/.genesis-tools/mcp-manager/config.json`. 2026-08-29: a full-suite run reset
 * `~/.genesis-tools/ai/config.json` to an empty default, losing every account
 * entry (the vault survived, so nothing was unrecoverable, but the metadata had
 * to be rebuilt by hand).
 *
 * The mechanism both times: `Storage` resolved its base directory ONCE, in the
 * constructor. A cached instance or a module-level singleton built while a
 * sandbox `GENESIS_TOOLS_HOME` was set outlived the `afterEach` that restored the
 * real home, and its next write landed on the real path. `Storage` now resolves
 * the root on every use and `AiConfigStore` rebinds when it moves, but a path
 * captured outside them (a module-level constant built from `genesisToolsDir`)
 * still freezes the home at import, and an unset variable still means the real
 * home. So this guard stays.
 *
 * An opt-in per-file sandbox (`setupStorageSandbox`, retired 2026-11-10) guarded
 * this only for the files that installed it, and neither incident was in one. So
 * this check is ALWAYS ON, and it is
 * checked at WRITE time against the resolved path rather than at construction
 * time — the whole failure is that the path was resolved too early.
 *
 * 🛑 "Always on" used to mean `NODE_ENV=test`, and that was a hole. `bun test`
 * sets NODE_ENV only when it is not ALREADY set (oven-sh/bun#4118, closed as
 * working-as-intended), so any parent that exports `NODE_ENV=development`
 * disables the guard silently. Measured 2026-09-22: the Claude Code process on
 * this machine carried that value, and a full run wrote a probe log into the
 * real store. `guardReason()` now answers with three process signals plus the
 * one that needs no process detection at all — an installed sandbox home.
 *
 * Production is unaffected: `GENESIS_TOOLS_HOME` is unset there, `Bun.main` is
 * not a test file, and the preload flag is set only by `bun test`.
 */

/** Deliberate opt-out for a test that genuinely must touch the real home. */
const ESCAPE_HATCH = "GENESIS_TOOLS_ALLOW_REAL_HOME_IN_TESTS";

/**
 * A real path-boundary check, NOT a string prefix: a prefix test would wrongly
 * accept "/tmp/sbX-evil" for root "/tmp/sbX". Only a whole `..` segment leaves the root; a
 * child named `..cache` is inside it, and treating it as outside let a write into the real
 * store through the guard.
 */
export function isInside(root: string, target: string): boolean {
    const rel = relative(root, target);

    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The real store, ignoring any `GENESIS_TOOLS_HOME` override. */
export function realGenesisToolsRoot(): string {
    // lint-rules-ignore: this function's whole contract is to bypass the override — it is what the guard compares against
    return join(homedir(), ".genesis-tools");
}

export { isTestProcess };

/**
 * True when a sandbox home is installed, so the real store is out of bounds for THIS process
 * whatever else is true of it.
 *
 * 🛑 This is the signal that needs no test detection at all, and it is the strongest one here.
 * `GENESIS_TOOLS_HOME` is unset in production, so it can never fire for a real user; it is set
 * only by `preload-test-sandbox.ts` and by a caller that deliberately redirected the store. When
 * it IS set and a write still resolves into the real `~/.genesis-tools`, that write is by
 * definition the bug this file exists to catch: a path resolved before the sandbox existed.
 * Asking "is this a test?" is a proxy for that question, and a proxy can be wrong. This cannot.
 */
export function sandboxInstalled(): boolean {
    if (!env.tools.hasExplicitHome()) {
        return false;
    }

    return canonical(env.tools.getHome()) !== canonical(homedir());
}

/**
 * Whether this process keeps its data somewhere else than in the user's own `~/.genesis-tools`: a sandbox home, or a
 * test process without one (`userHome`). Things that all homes of a Mac share, such as the trash in `/tmp`, ask this.
 */
export function usesAnotherHome(): boolean {
    return canonical(env.tools.getHome()) !== canonical(homedir());
}

/**
 * Why the guard is armed for this process, or `null` when it is not.
 *
 * `entrypoint` exists so a test can ask what a NON-test process would see. Inside `bun test`
 * `Bun.main` is always a test file, so that signal cannot otherwise be switched off.
 */
export function guardReason(entrypoint?: string): string | null {
    if (sandboxInstalled()) {
        return "a GENESIS_TOOLS_HOME sandbox is installed, so the real store is out of bounds";
    }

    return testProcessReason(entrypoint);
}

/**
 * Resolve symlinks as far up as the path really exists, then re-attach the
 * components that do not exist yet. Also makes a relative path absolute: a bare
 * "config.json" while the cwd is inside the real store used to slip through the
 * guard entirely (PR #343 review t22).
 *
 * Resolving only the target's immediate parent was not enough (review t20). For
 * "/tmp/link/new/config.json", where "link" points into the real store and "new"
 * does not exist yet, realpathSync("/tmp/link/new") throws, the lexical fallback
 * kept "link" unresolved, and the guard passed — after which the recursive mkdir
 * followed the link and wrote into the real store anyway.
 */
function canonical(path: string): string {
    const absolute = resolve(path);
    const missing: string[] = [];
    let current = absolute;

    for (;;) {
        try {
            const existing = realpathSync(current);
            return missing.length > 0 ? join(existing, ...missing) : existing;
        } catch {
            const parent = dirname(current);

            if (parent === current) {
                return absolute;
            }

            missing.unshift(basename(current));
            current = parent;
        }
    }
}

/**
 * Throw if `targetPath` is inside the real store while running under test.
 *
 * Reads are deliberately NOT guarded: a test reading the user's real config is
 * merely impure, while a write is data loss.
 */
export function assertTestSafePath(targetPath: string, operation: string): void {
    const reason = guardReason();

    if (reason === null) {
        return;
    }

    if (env.getTrimmed(ESCAPE_HATCH)) {
        return;
    }

    if (!isInside(canonical(realGenesisToolsRoot()), canonical(targetPath))) {
        return;
    }

    throw new Error(
        `Refusing to ${operation} "${targetPath}" from a test: that is the REAL ~/.genesis-tools, not a sandbox.\n` +
            `Guard armed by: ${reason}.\n` +
            `GENESIS_TOOLS_HOME was unset when this path was built, or a path was captured at import (a module-level\n` +
            `constant) before the test sandbox was installed.\n` +
            `Fix the test: keep GENESIS_TOOLS_HOME set (the test preload sets it; set your own mkdtemp dir BEFORE the\n` +
            `module under test is imported), and build paths at use time. See utils/bun/preload-test-sandbox.ts.\n` +
            `If this write is genuinely intended, set ${ESCAPE_HATCH}=1.`
    );
}

/**
 * Delete a path only after proving it is not inside the real store.
 *
 * `rmSync` is a raw `node:fs` call, so `assertTestSafePath` never sees it. A test
 * that resolves its target from `env.tools.getHome()` deletes the developer's own
 * config the moment the sandbox preload is missing or late.
 *
 * A separate `it(...)` asserting the sandbox is in place does NOT cover this:
 * `beforeEach` runs before every test in the describe, including that assertion,
 * so the delete happens first and the guard fails only after the data is gone
 * (verified 2026-08-29). The check has to sit immediately before the delete.
 */
export function rmTestPath(targetPath: string): void {
    if (isInside(canonical(realGenesisToolsRoot()), canonical(targetPath))) {
        throw new Error(
            `Refusing to delete "${targetPath}" from a test: that is the REAL ~/.genesis-tools, not a sandbox.\n` +
                `The GENESIS_TOOLS_HOME sandbox preload did not take effect. See utils/bun/preload-test-sandbox.ts.`
        );
    }

    rmSync(targetPath, { force: true });
}
