/**
 * Client-safe env facade (@app/utils/env.client).
 *
 * Unlike @app/utils/env this module pulls in no node builtins (no node:os /
 * node:process) and no bare-specifier imports, which makes it safe to:
 *  - value-import from browser/client trees (env-core falls back to
 *    import.meta.env when `process` is absent — VITE_-prefixed vars only);
 *  - import RELATIVELY from vite.config.ts / drizzle.config.ts. Config
 *    bundlers inline relative imports but externalize bare ones, so a bare
 *    "@genesiscz/utils/env" import is unresolvable at config-load time in isolated
 *    workspaces (this exact failure kept src/dashboard/apps/web from booting).
 *
 * Server-only accessors (API keys, homedir-based paths, process-env
 * snapshots) intentionally stay in @app/utils/env.
 */

// Relative on purpose — keeps the whole module inlinable by config bundlers.
import { getRaw, getTrimmed, getWithDefault, has, isFlag, isNonEmpty, parseIntEnv } from "./env/env-core";

export type { EnvKey } from "./env/env-core";

export const env = {
    get: getRaw,
    getTrimmed,
    has,
    isNonEmpty,
    isFlag,

    node: {
        getEnv: () => getTrimmed("NODE_ENV"),
        isProduction: () => getRaw("NODE_ENV") === "production",
        getPort: (fallback?: string) => getTrimmed("PORT") ?? fallback,
        /**
         * True inside a vitest run. Vitest sets VITEST for the config load and every worker.
         * Presence, not `isFlag`: the value is "true", so an exact `=== "1"` test never fires.
         */
        isVitest: () => isNonEmpty("VITEST"),
    },

    dashboard: {
        /** Loopback unless the DashboardApp launcher, or the caller's fallback, says otherwise. */
        getBindHost: (fallback = "127.0.0.1") => getWithDefault("DASHBOARD_BIND_HOST", fallback),
        shouldOpenBrowser: () => isFlag("DASHBOARD_OPEN_BROWSER"),
        isDevtoolsEnabled: () => isFlag("DASHBOARD_DEVTOOLS"),
        /** The background log a detached or launchd DashboardApp child writes to; unset in the foreground. */
        getLogFile: () => getTrimmed("DASHBOARD_LOG_FILE"),
        getQaBaseUrl: () => getWithDefault("DD_QA_BASE_URL", "http://localhost:3042"),
        getPublicPort: () => getTrimmed("DEV_DASHBOARD_PUBLIC_PORT"),
        getDiskDuTimeoutMs: () => parseIntEnv("DD_DISK_DU_TIMEOUT_MS", 0),
    },

    db: {
        getSqlitePath: (fallback = ".data/dashboard.sqlite") => getWithDefault("SQLITE_PATH", fallback),
        getMigrationsDir: () => getTrimmed("MIGRATIONS_DIR"),
    },

    tools: {
        getRoot: () => getTrimmed("GENESIS_TOOLS_ROOT"),
    },

    test: {
        /**
         * The per-process temp root `src/utils/bun/preload-test-tmpdir.ts` creates and removes
         * at exit. Set only inside a test run, and read by `paths.tmpdir()` so a fixture built
         * through the repo helper lands inside the sandbox instead of in `/tmp`.
         */
        getTmpRoot: () => getTrimmed("GENESIS_TEST_TMP_ROOT"),
    },

    youtube: {
        getGitSha: () => getTrimmed("YOUTUBE_GIT_SHA"),
        getUiPort: () => getTrimmed("YOUTUBE_UI_PORT"),
    },

    spotify: {
        getUiPort: () => getTrimmed("SPOTIFY_UI_PORT"),
    },

    work: {
        getUiPort: () => getTrimmed("WORK_UI_PORT"),
    },

    ui: {
        /**
         * Dashboard look for this dev server (`cyberpunk`, `gold-bento`, `native`). VITE_-prefixed so
         * the browser bundle sees the same value as SSR; see `@ui/theme/dashboard-theme`.
         */
        getTheme: () => getTrimmed("VITE_GT_UI_THEME"),
    },

    extension: {
        /** EXT_DEV=1 enables the dev-reload WebSocket in the extension build. */
        isDevReload: () => isFlag("EXT_DEV"),
        /** EXT_TARGET selects the two-pass build config ('modules' | 'content-script'). */
        getBuildTarget: () => getTrimmed("EXT_TARGET"),
        /** EXT_OUT_DIR builds the extension into another folder, and then no copy goes to the main checkout. */
        getOutDir: () => getTrimmed("EXT_OUT_DIR"),
        /** CDP_URL overrides the default devtools-CLI CDP endpoint (127.0.0.1:9333). */
        getCdpUrl: () => getTrimmed("CDP_URL"),
    },
} as const;

export type EnvClient = typeof env;
