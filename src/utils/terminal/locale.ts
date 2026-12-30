import { execSync } from "node:child_process";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { shellQuote } from "@genesiscz/utils/shell/quote";

const UTF8_PATTERN = /utf-?8/i;

function envHasUtf8(value: string | undefined): value is string {
    return Boolean(value && UTF8_PATTERN.test(value));
}

let appleLocaleBaseCache: { value: string | undefined } | undefined;

function readAppleLocaleBase(): string | undefined {
    if (appleLocaleBaseCache) {
        return appleLocaleBaseCache.value;
    }

    const value = probeAppleLocaleBase();
    appleLocaleBaseCache = { value };
    return value;
}

function probeAppleLocaleBase(): string | undefined {
    if (process.platform !== "darwin") {
        return undefined;
    }

    try {
        const raw = execSync("defaults read NSGlobalDomain AppleLocale", {
            encoding: "utf-8",
            timeout: 1000,
        }).trim();

        return raw.split("@")[0]?.replace(/_/g, "-");
    } catch (error) {
        logger.debug({ error, command: "defaults read NSGlobalDomain AppleLocale" }, "Unable to read Apple locale");
        return undefined;
    }
}

export function resolveUtf8Locale(): string {
    for (const key of ["LC_ALL", "LANG", "LC_CTYPE"] as const) {
        const value = env.get(key);

        if (envHasUtf8(value)) {
            return value;
        }
    }

    const appleLocale = readAppleLocaleBase();

    if (appleLocale?.startsWith("cs")) {
        return "cs_CZ.UTF-8";
    }

    if (appleLocale) {
        const normalized = appleLocale.replace(/-/g, "_");
        return `${normalized}.UTF-8`;
    }

    return "en_US.UTF-8";
}

/**
 * Test-sandbox markers. A `bun test` run redirects the whole tool home with
 * `GENESIS_TOOLS_HOME` (plus a private `TMPDIR` under `GENESIS_TEST_TMP_ROOT`),
 * so any terminal that inherits them reads an EMPTY, throwaway `~/.genesis-tools`
 * and reports every account, token and config as missing. Observed 2026-09-18:
 * a suite run on 2026-09-14 started the shared tmux server, tmux captured that
 * sandbox env globally, and four days of dashboard terminals inherited it —
 * `tools cc run <account>` answered "No accounts with a long-lived token" while
 * the real vault was intact, and `tools dev-dashboard ui restart` stopped the
 * live agent using a state file inside the deleted sandbox.
 */
export const TEST_SANDBOX_ENV_KEYS = ["GENESIS_TOOLS_HOME", "GENESIS_TEST_TMP_ROOT"] as const;

// Only a whole `..` segment leaves the root: a child named `..cache` is still inside it. Both paths are resolved
// first: a raw string compare let `root/../root-user` pass as inside, and on Windows a `/`-separated TMPDIR never
// matched the `\` separator at all.
function isInside(candidate: string, root: string): boolean {
    const rel = relative(resolve(root), resolve(candidate));

    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Remove the sandbox redirect IN PLACE so a spawned terminal sees the real home. It stays when tmux talks to the
 * test's own private socket: that server dies with the run, and its terminals must not reach the real home.
 */
export function stripTestSandboxEnv(target: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const tmpRoot = target.GENESIS_TEST_TMP_ROOT;
    const home = target.GENESIS_TOOLS_HOME;

    // lint-rules-ignore: reads the target environment, not the caller's; a set TMUX names a server whatever TMUX_TMPDIR says
    if (tmpRoot && !target.TMUX && target.TMUX_TMPDIR && isInside(target.TMUX_TMPDIR, tmpRoot)) {
        return target;
    }

    // Only a TEST run's home goes. A `GENESIS_TOOLS_HOME` set on purpose (a sandboxed root a
    // worktree build or a dev dashboard runs under) was stripped too, so every terminal it spawned
    // read and wrote the real config and vault. A test run is recognised by its markers: the
    // test temp root, `NODE_ENV=test`, or the `gt-test-home-*` name the sandbox preload gives it.
    const isTestRun =
        Boolean(tmpRoot) ||
        target.NODE_ENV === "test" ||
        (home !== undefined && basename(home).startsWith("gt-test-home-"));

    if (isTestRun) {
        for (const key of TEST_SANDBOX_ENV_KEYS) {
            delete target[key];
        }
    }

    // NODE_ENV/TMPDIR are legitimate variables in general, so only the test
    // values go: "test", and a TMPDIR that lives inside the sandbox root (which
    // is deleted when the suite ends, breaking every later mkdtemp in the pane).
    if (target.NODE_ENV === "test") {
        delete target.NODE_ENV;
    }

    // A prefix test alone also matches a SIBLING: `/tmp/gt-test-abc-user` starts with
    // `/tmp/gt-test-abc` without being inside it, and deleting its TMPDIR breaks a sandbox
    // that was never ours. The path must be the root itself or sit under a separator.
    if (tmpRoot && target.TMPDIR && isInside(target.TMPDIR, tmpRoot)) {
        delete target.TMPDIR;
    }

    return target;
}

export function buildTerminalSpawnEnv(base: NodeJS.ProcessEnv = env.getProcessEnv()): NodeJS.ProcessEnv {
    const locale = resolveUtf8Locale();

    // Color env vars come in two shapes: "force monochrome" (NO_COLOR, FORCE_COLOR=0,
    // CLICOLOR_FORCE=0, CARGO_TERM_COLOR=never, PIP_NO_COLOR=1) and "force color"
    // (FORCE_COLOR=1, CLICOLOR=1, CLICOLOR_FORCE=1). Parents like Claude Code
    // subprocess paths or a stale tmux server's captured global env commonly inject
    // the monochrome variants to keep ANSI out of captured tool output — and once a
    // tmux server captures them in its global env they outlive every dashboard
    // restart, making Claude TUI and other coloured CLIs render monochrome forever.
    // For a terminal we OWN we want colours, so strip the monochrome vars and
    // overlay positives below. Strips intentionally include FORCE_COLOR/CLICOLOR_FORCE
    // even though we re-set them — the parent's value may be "0", and a later spread
    // would otherwise resurrect it.
    const childEnv: NodeJS.ProcessEnv = stripTestSandboxEnv({ ...base });
    delete childEnv.NO_COLOR;
    delete childEnv.FORCE_COLOR;
    delete childEnv.CLICOLOR_FORCE;
    delete childEnv.CARGO_TERM_COLOR;
    delete childEnv.PIP_NO_COLOR;

    return {
        ...childEnv,
        LANG: locale,
        LC_ALL: locale,
        LC_CTYPE: locale,
        // `||` (not `??`) so an inherited empty string `""` is replaced — `??`
        // only catches null/undefined and would silently keep the empty value.
        COLORTERM: base.COLORTERM || "truecolor",
        // Claude Code clamps to 256-color whenever $TMUX is set unless this is
        // present at process launch (settings.json is too late — module load time).
        CLAUDE_CODE_TMUX_TRUECOLOR: base.CLAUDE_CODE_TMUX_TRUECOLOR || "1",
        FORCE_COLOR: "1",
        CLICOLOR: "1",
        CLICOLOR_FORCE: "1",
    };
}

export function terminalLocaleEnvRecord(): Record<string, string> {
    const locale = resolveUtf8Locale();

    return {
        LANG: locale,
        LC_ALL: locale,
        LC_CTYPE: locale,
    };
}

export function localeExportPrefix(): string {
    const locale = resolveUtf8Locale();

    return `export LANG=${shellQuote(locale)} LC_ALL=${shellQuote(locale)} LC_CTYPE=${shellQuote(locale)}; `;
}
