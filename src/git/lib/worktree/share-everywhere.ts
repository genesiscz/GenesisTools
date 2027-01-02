import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGit, getMainRepoRootSync } from "@genesiscz/utils/git";
import { escapeShellArg } from "@genesiscz/utils/string";

/** One global git hook, by git's own `hook.<name>.*` config. It adds nothing to a repository and replaces no hook. */
const HOOK_NAME = "gt-share-source";
const EVENT_KEY = `hook.${HOOK_NAME}.event`;
const COMMAND_KEY = `hook.${HOOK_NAME}.command`;
const SCRIPT = "share-hook.sh";

/** A config read or write, or a hook list: git answers in milliseconds, or something holds the file. */
const GIT_TIMEOUT_MS = 10_000;

/** Below it the files are not worth a second of `git worktree add`: 20 MB per worktree. */
export const SHARE_MIN_BYTES = 20_000_000;

/** The main checkout's script: a linked worktree of GenesisTools may be removed later. */
export function shareHookScript(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const inMain = join(getMainRepoRootSync(here), "src/git/lib/worktree", SCRIPT);
    return existsSync(inMain) ? inMain : join(here, SCRIPT);
}

/** A missing script (GenesisTools moved or removed) must not break a checkout anywhere on the Mac. */
export function shareHookCommand(script = shareHookScript()): string {
    const path = escapeShellArg(script);
    return `[ -x ${path} ] && ${path} "$@" || true; :`;
}

export interface ShareHookStatus {
    on: boolean;
    command: string | null;
    /** The hook names a script that is not there any more. */
    stale: boolean;
}

export async function shareHookStatus(): Promise<ShareHookStatus> {
    const { executor } = createGit();
    const result = await executor.exec(["config", "--global", "--get", COMMAND_KEY], { timeout: GIT_TIMEOUT_MS });
    const command = result.success ? result.stdout.trim() || null : null;
    const script = command?.match(/^\[ -x '?([^']+?)'? \]/)?.[1];
    return { on: command !== null, command, stale: script !== undefined && !existsSync(script) };
}

/** Whether this git runs hooks from its config: an older one ignores the keys without a word. */
export async function gitRunsConfigHooks(repo: string): Promise<boolean> {
    const { executor } = createGit({ cwd: repo });
    const probe = ["-c", "hook.gt-probe.event=post-checkout", "-c", "hook.gt-probe.command=true"];
    const result = await executor.exec([...probe, "hook", "list", "post-checkout"], { timeout: GIT_TIMEOUT_MS });
    return result.success && result.stdout.includes("gt-probe");
}

export async function setShareHook(on: boolean): Promise<void> {
    const { executor } = createGit();

    if (!on) {
        // Exit 128 or 5: there was no such section.
        await executor.exec(["config", "--global", "--remove-section", `hook.${HOOK_NAME}`], {
            timeout: GIT_TIMEOUT_MS,
        });
        return;
    }

    for (const [key, value] of [
        [EVENT_KEY, "post-checkout"],
        [COMMAND_KEY, shareHookCommand()],
    ]) {
        const result = await executor.exec(["config", "--global", "--replace-all", key, value], {
            timeout: GIT_TIMEOUT_MS,
        });

        if (!result.success) {
            throw new Error(`git config --global ${key} failed: ${result.stderr.trim()}`);
        }
    }
}
