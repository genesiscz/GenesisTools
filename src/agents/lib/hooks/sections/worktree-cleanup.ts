import { asSwitch, type HookConfigSection, partOf, switchOr } from "@genesiscz/utils/agents/hooks/config-section";

/**
 * The Stop-phase note about a worktree this session is done with: it is clean, and its commits are on a remote or in
 * the main checkout. It fires once per worktree and commit, so a worktree that waits for a review is named again only
 * after new commits (the review fixes) landed. It removes nothing, and it costs one extra turn, so it is opt-in.
 */
export interface WorktreeCleanupConfig {
    enabled: boolean;
}

const KEY = "worktreeCleanup.enabled";
const DEFAULT_WORKTREE_CLEANUP: WorktreeCleanupConfig = { enabled: false };

/** The worktree clean-up note's part of `hooks.json`. */
export const WORKTREE_CLEANUP_HOOK_SECTION: HookConfigSection<WorktreeCleanupConfig> = {
    key: "worktreeCleanup",
    defaults: () => ({ ...DEFAULT_WORKTREE_CLEANUP }),
    merge: (stored, problems) => ({
        enabled: switchOr(problems, {
            field: KEY,
            value: partOf(stored).enabled,
            fallback: DEFAULT_WORKTREE_CLEANUP.enabled,
        }),
    }),
    settable: [KEY],
    owns: (key) => key.startsWith("worktreeCleanup."),
    set: (current, key, value) => {
        if (key !== KEY) {
            throw new Error(`unknown key: ${key}. Settable: ${KEY}`);
        }

        return { ...current, enabled: asSwitch(key, value) };
    },
    entries: ({ enabled }) => (enabled ? ["stop"] : []),
    doctor: ({ enabled }) => [[KEY, String(enabled)]],
};
