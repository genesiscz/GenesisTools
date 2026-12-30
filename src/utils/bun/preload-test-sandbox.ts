import { afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTerminalEnvKey } from "@genesiscz/utils/agent/identity/terminals";
import { env } from "@genesiscz/utils/env";
import { type NativeSessionProvider, nativeHomeOverrideVariable } from "@genesiscz/utils/providers/session-paths";

/**
 * Force every test process to use a throwaway `~/.genesis-tools` root.
 *
 * 🛑 THIS FILE HAS NO CLEANUP OF ITS OWN, and that is load-bearing on bunfig ordering.
 * The `gt-test-home-*` directory below is removed only because `tmpdir()` already resolves
 * through the TMPDIR that `preload-test-tmpdir.ts` redirected EARLIER IN THE SAME ISOLATE,
 * so it lands inside that file's per-process root and dies with it.
 *
 * Measured 2026-09-15: swapping the two entries in `bunfig.toml` leaks one `gt-test-home-*`
 * directory per TEST FILE straight into the real temp folder (0 before the swap, 2 after a
 * two-file run), which is roughly 1600 per full suite. `preload-test-tmpdir.ts` MUST stay
 * above this file in `[test].preload`.
 *
 * `Storage` resolves its root from `GENESIS_TOOLS_HOME || homedir()`, so any test
 * that touches config, caches or databases without setting that variable writes
 * to the user's REAL data. That is not theoretical: the AI config suite persisted
 * a `test-app` block into the live `ai/config.json` on every run until 2026-07-29.
 *
 * Per-file discipline does not hold, because the next test written without the
 * override silently reintroduces the bug. Setting it here means the sandbox is
 * the default and an author has to opt OUT deliberately.
 *
 * Loaded from bunfig.toml's `[test] preload`, so it runs before any test module
 * is imported and before any `Storage` instance can capture the root.
 *
 * Escape hatches:
 *  - Set `GENESIS_TOOLS_HOME` yourself (a test wanting a specific fixture root).
 *  - Set `GENESIS_TOOLS_TEST_ALLOW_REAL_HOME=1` for a test that must exercise the
 *    real user directory. Nothing in the suite should need this.
 *
 * Installing the sandbox once is NOT enough, which is what 2026-08-29 proved: a
 * full-suite run reset the live `ai/config.json` to an empty default. Four test
 * files call `env.testing.unset("GENESIS_TOOLS_HOME")` in their teardown, and any
 * one of them leaves the process pointing at the REAL home for every test that
 * follows. Worse, `AiConfigStore` is a process-wide singleton that captured its path
 * when it was first loaded, so it can keep writing the real file long after the
 * env is fixed. So the sandbox is also RE-ASSERTED after every test, and the
 * cached config singletons are dropped whenever it had drifted.
 */
function installSandbox(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    if (env.tools.hasExplicitHome()) {
        return;
    }

    // `env.testing.set` writes straight through to `process.env`, which is what
    // this needs: `Storage` reads the facade, but so do third-party consumers of
    // the raw variable, and the sandbox has to be visible to both.
    const sandboxRoot = mkdtempSync(join(tmpdir(), "gt-test-home-"));
    env.testing.set("GENESIS_TOOLS_HOME", sandboxRoot);
    guardSandbox(sandboxRoot);
}

/**
 * Drop config singletons that may be holding a path resolved under a different
 * root. Dynamic + best-effort on purpose: a preload must never be the reason a
 * suite fails to start.
 */
async function invalidateConfigSingletons(): Promise<void> {
    try {
        const { AiConfigStore } = await import("@genesiscz/utils/ai/config/AiConfigStore");
        AiConfigStore.invalidate();
    } catch {
        // The module is not part of every test binary's graph; nothing to drop.
    }
}

/**
 * Keep the variable from ever being ABSENT during a test run.
 *
 * The invariant is deliberately narrow: unset means `Storage` falls back to
 * `homedir()` and writes the user's real store, which is the whole failure. A
 * DIFFERENT value is fine and must be left alone: several suites install their
 * own fixture root on purpose, and forcing them back to this one breaks them
 * (50 tests, measured).
 */
function guardSandbox(sandboxRoot: string): void {
    afterEach(async () => {
        if (env.getTrimmed("GENESIS_TOOLS_HOME")) {
            return;
        }

        env.testing.set("GENESIS_TOOLS_HOME", sandboxRoot);
        // A singleton may already be holding a path resolved while the variable
        // was missing, so dropping it is part of restoring the invariant.
        // Awaited, not fire-and-forget: bun can start the next test before the
        // invalidation runs, and that test would write through the cached
        // real-home path (PR #343 review t27).
        await invalidateConfigSingletons();
    });
}

/**
 * Obsidian's own config (`obsidian.json`) lives outside `~/.genesis-tools`, so the sandbox above did not cover it: the
 * vault discovery read the user's real one and the question tool's Obsidian sink wrote `<fixture>/Questions/<date>.md`
 * into the real vault on every run (`gt-ask-fixture/`, `project/`, `subdirectory/`, and about 5,000 test entries in the
 * real `GenesisTools/Questions/` logs, cleaned 2026-10-13). An empty folder answers "no vault"; a test that needs one
 * passes its own `OBSIDIAN_CONFIG_DIR` or a vault override.
 */
function isolateObsidian(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const sandboxRoot = env.getTrimmed("OBSIDIAN_CONFIG_DIR") ?? mkdtempSync(join(tmpdir(), "gt-test-obsidian-"));
    env.testing.set("OBSIDIAN_CONFIG_DIR", sandboxRoot);
    afterEach(() => {
        if (env.test.allowsRealHome() || env.getTrimmed("OBSIDIAN_CONFIG_DIR")) {
            return;
        }

        env.testing.set("OBSIDIAN_CONFIG_DIR", sandboxRoot);
    });
}

/**
 * The Codex model catalog reads the Codex CLI's own `models_cache.json` from the real home, so a test that reached it
 * depended on whichever models this Mac's Codex CLI last fetched. A missing file answers "no cache"; a test that needs
 * one writes a fixture and passes its path.
 */
function isolateCodexModelsCache(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const missing = join(mkdtempSync(join(tmpdir(), "gt-test-codex-models-")), "models_cache.json");
    env.testing.set("GENESIS_TOOLS_CODEX_MODELS_CACHE", env.getTrimmed("GENESIS_TOOLS_CODEX_MODELS_CACHE") ?? missing);
}

/**
 * Who-is-calling keys a harness or a host app sets for the processes it starts (`*_HOME` stay). A terminal's keys
 * come from the identity's terminal table (`isTerminalEnvKey`), so a new terminal is removed here too.
 */
export const AMBIENT_AGENT_ENV_PREFIXES = ["CLAUDE_CODE_", "CODEX_", "GROK_", "COPILOT_", "T3CODE_"];
export const AMBIENT_AGENT_ENV_KEYS = [
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_AGENT_SDK_VERSION",
    "AI_AGENT",
    "GENESIS_AGENTS_SESSION",
    "GT_RENDEZVOUS_SESSION",
    "TOOLS_CLAUDE_AUTH",
];
/** The account stamp a launcher exports (`accountEnvVar`) and the account an embed launcher is asked for (`embedAccountEnvVar`). */
const ACCOUNT_STAMP = /^TOOLS_[A-Z0-9]+(?:_EMBED)?_ACCOUNT$/;

export function isAmbientAgentEnvKey(name: string): boolean {
    if (name.endsWith("_HOME")) {
        return false;
    }

    return (
        AMBIENT_AGENT_ENV_KEYS.includes(name) ||
        isTerminalEnvKey(name) ||
        ACCOUNT_STAMP.test(name) ||
        AMBIENT_AGENT_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
    );
}

/**
 * A run started inside Claude Code, Codex, Grok, T3 Code, cmux or tmux inherits that host's session ids, account
 * stamps and pane ids, so a test that read the ambient env passed here and failed on CI (which has none of them).
 * Every such key is removed before the first test; a test that needs one sets it itself.
 */
function isolateAgentEnv(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    for (const name of Object.keys(env.getProcessEnv())) {
        if (isAmbientAgentEnvKey(name)) {
            env.testing.unset(name);
        }
    }
}

/**
 * T3 Code's state database (`<T3CODE_HOME>/userdata/statev2.sqlite`) lives outside `~/.genesis-tools` too: every
 * session listing reads which T3 thread runs each session (`t3SessionThreads`), so a test read this Mac's real
 * threads. `T3CODE_HOME` points at an empty folder ("no T3 Code"), also when the run inherited one; a test that needs
 * threads writes its own database and passes its folder.
 */
function isolateT3Home(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const sandboxRoot = mkdtempSync(join(tmpdir(), "gt-test-t3-home-"));
    env.testing.set("T3CODE_HOME", sandboxRoot);
    afterEach(() => {
        if (!env.test.allowsRealHome() && !env.getTrimmed("T3CODE_HOME")) {
            env.testing.set("T3CODE_HOME", sandboxRoot);
        }
    });
}

/**
 * The native agent homes (`CLAUDE_CONFIG_DIR`, `GROK_HOME`) live outside `~/.genesis-tools` too. Decision delivery
 * reads the live Claude receivers from `<claude home>/sessions` and asks the Grok leader on `<grok home>/leader.sock`,
 * so a test that did not script them read this Mac's real peer registry, or connected to the real Grok leader. Each
 * variable points at a fresh empty folder, also when the run inherited one: an agent session that runs the suite
 * often carries its own real `CLAUDE_CONFIG_DIR`. A test that needs a home sets its own inside the test.
 */
function isolateNativeHomes(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const sandboxed = (kind: NativeSessionProvider): [string, string] => {
        const name = nativeHomeOverrideVariable(kind);
        return [name, mkdtempSync(join(tmpdir(), `gt-test-${kind}-home-`))];
    };
    // Codex keeps its home: its sessions are not a delivery receiver, and CODEX_HOME is a comma list its tests set.
    const homes = Object.fromEntries([sandboxed("claude"), sandboxed("grok")]);

    for (const [name, home] of Object.entries(homes)) {
        env.testing.set(name, home);
    }

    // A test that unsets one for its own case must not leave the rest of the run on the real home.
    afterEach(() => {
        for (const [name, home] of Object.entries(homes)) {
            if (!env.getTrimmed(name)) {
                env.testing.set(name, home);
            }
        }
    });
}

/**
 * GenesisTools.app lives in the app home (`env.tools.getAppHome()`), which does not follow GENESIS_TOOLS_HOME, so a
 * test that reached the bundle path saw this Mac's installed app. An empty folder answers "not installed": no test opens
 * or replaces the real bundle. A test that needs a launcher makes one and passes its own GENESIS_TOOLS_APP_HOME.
 */
function isolateAppHome(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const sandboxRoot = mkdtempSync(join(tmpdir(), "gt-test-app-home-"));
    env.testing.set("GENESIS_TOOLS_APP_HOME", sandboxRoot);
    afterEach(() => {
        if (!env.test.allowsRealHome() && !env.getTrimmed("GENESIS_TOOLS_APP_HOME")) {
            env.testing.set("GENESIS_TOOLS_APP_HOME", sandboxRoot);
        }
    });
}

/** Names the config file of the Azure DevOps tool, whose templates folder is beside it. A shell that exports it named the real one. */
function isolateAzureDevops(): void {
    if (!env.test.allowsRealHome()) {
        env.testing.unset("AZURE_DEVOPS_CONFIG");
    }
}

function isolateLogDir(): void {
    if (env.test.allowsRealHome()) {
        return;
    }

    const sandboxRoot = mkdtempSync(join(tmpdir(), "gt-test-logs-"));
    env.testing.set("GENESIS_TOOLS_LOG_DIR", sandboxRoot);
    afterEach(() => {
        if (!env.test.allowsRealHome()) {
            env.testing.set("GENESIS_TOOLS_LOG_DIR", sandboxRoot);
        }
    });
}

installSandbox();
isolateLogDir();
isolateAppHome();
isolateAgentEnv();
isolateObsidian();
isolateCodexModelsCache();
isolateNativeHomes();
isolateT3Home();
isolateAzureDevops();
