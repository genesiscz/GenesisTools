import { homedir } from "node:os";
import { cwd } from "node:process";
import {
    createApiKeyAccessor,
    type EnvKey,
    getFirstEnvKey,
    getFirstValue,
    getRaw,
    getTrimmed,
    getWithDefault,
    has,
    isFlag,
    isNonEmpty,
    isOptIn,
    parseIntEnv,
} from "@genesiscz/utils/env/env-core";
import { withScopedEnv } from "@genesiscz/utils/env/env-scoped";
import { restoreEnv, setEnv, snapshotEnv, unsetEnv, withEnvOverrides } from "@genesiscz/utils/env/env-testing";
import { refuseUnprotectedTestRun } from "@genesiscz/utils/env/unprotected-test-run";
import { ALLOW_REAL_HOME_FLAG, userHome } from "@genesiscz/utils/env/user-home";
import { env as envClient } from "@genesiscz/utils/env.client";

// Almost every test file reaches this module, so this is where a run without the test preload ends.
refuseUnprotectedTestRun();

const XAI_API_KEYS = ["XAI_API_KEY", "X_AI_API_KEY"] as const;
// HuggingFace local inference accepts either name depending on the library version.
const HF_TOKEN_KEYS = ["HUGGINGFACE_TOKEN", "HF_TOKEN"] as const;
// GitHub CLI and apps disagree on the canonical name — never use `gh auth token` here.
const GITHUB_TOKEN_KEYS = ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN"] as const;
const EDITOR_KEYS = ["VISUAL", "EDITOR"] as const;
const LOCALE_PREFERENCE_KEYS = ["LC_TIME", "LANG", "LC_ALL"] as const;
/** Same keys `~/.config/shell/pm-no-proxy.zsh` unsets. Bun snapshots these at process start. */
const PROXY_ENV_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] as const;

function xaiApiKey(): string | undefined {
    return getFirstValue(XAI_API_KEYS);
}

function xaiApiEnvKey(): EnvKey | undefined {
    return getFirstEnvKey(XAI_API_KEYS);
}

export const env = {
    get: getRaw,
    getTrimmed,
    has,
    isNonEmpty,
    isFlag,
    getFirstValue: (keys: readonly EnvKey[]) => getFirstValue(keys),
    getFirstEnvKey: (keys: readonly EnvKey[]) => getFirstEnvKey(keys),

    /** Shallow copy of process.env for child spawn inheritance and debug dumps. */
    getProcessEnv: snapshotEnv,
    /** Run with some variables overridden, then restore only those (for production code; tests use `testing`). */
    withScoped: withScopedEnv,

    /**
     * Spawn env with HTTP(S) proxy keys stripped. Grok's CLI wrapper sets a socks
     * proxy that Bun rejects; the `tools` launcher and detached children share this.
     */
    withoutProxy(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
        const snap = snapshotEnv();
        const rawNodeEnv = extra?.NODE_ENV ?? snap.NODE_ENV;
        const NODE_ENV: NodeJS.ProcessEnv["NODE_ENV"] =
            rawNodeEnv === "production" || rawNodeEnv === "test" ? rawNodeEnv : "development";
        const spawnEnv: NodeJS.ProcessEnv = { ...snap, ...extra, NODE_ENV };

        for (const key of PROXY_ENV_KEYS) {
            delete spawnEnv[key];
        }

        return spawnEnv;
    },

    // ── Top-level shortcuts (most common) ──────────────────────────────────
    getXAIApiKey: xaiApiKey,
    getXAIApiEnvKey: xaiApiEnvKey,
    hasXAIApiKey: () => xaiApiKey() !== undefined,

    /** xAI API + Grok CLI paths */
    x: {
        getApiKey: xaiApiKey,
        getApiEnvKey: xaiApiEnvKey,
        hasApiKey: () => xaiApiKey() !== undefined,
        getManagementKey: () => getTrimmed("XAI_MANAGEMENT_KEY"),
        getManagementEnvKey: () => (isNonEmpty("XAI_MANAGEMENT_KEY") ? "XAI_MANAGEMENT_KEY" : undefined),
        getTeamId: () => getTrimmed("XAI_TEAM_ID"),
        getTeamIdEnvKey: () => (isNonEmpty("XAI_TEAM_ID") ? "XAI_TEAM_ID" : undefined),
        getCliChatProxyBaseUrl: () =>
            getWithDefault("GROK_CLI_CHAT_PROXY_BASE_URL", "https://cli-chat-proxy.grok.com/v1"),
        getManagementApiBaseUrl: () => getWithDefault("GROK_MANAGEMENT_API_BASE_URL", "https://management-api.x.ai/v1"),
    },

    grok: {
        getHome: () => getTrimmed("GROK_HOME") ?? `${userHome()}/.grok`,
        /** The raw override, with NO homedir fallback — callers that resolve their own home base. */
        getHomeOverride: () => getTrimmed("GROK_HOME"),
    },

    t3: {
        /** T3 Code's home (`T3CODE_HOME`), `~/.t3` by default. */
        getHome: () => getTrimmed("T3CODE_HOME") ?? `${userHome()}/.t3`,
        /** The `t3` CLI T3 Code writes into its home, or the one this process's T3 parent named. */
        getCliPath: () => getTrimmed("T3CODE_CLI_PATH"),
    },

    android: {
        /** The Android SDK root (`platform-tools/adb`, `emulator/emulator`): `ANDROID_HOME`, then `ANDROID_SDK_ROOT`. */
        getSdkRoot: () =>
            getTrimmed("ANDROID_HOME") ?? getTrimmed("ANDROID_SDK_ROOT") ?? `${homedir()}/Library/Android/sdk`,
    },

    appium: {
        /** The Appium home that holds the installed drivers (`appium driver install` writes there). */
        getHome: () => getWithDefault("APPIUM_HOME", `${homedir()}/.appium`),
    },

    codex: {
        /** Codex CLI data root override. Codex accepts a comma-separated list of homes. */
        getHomeOverride: () => getTrimmed("CODEX_HOME"),
        /**
         * `GENESIS_TOOLS_CODEX_MODELS_CACHE`: the Codex CLI model cache GenesisTools reads instead of
         * `<CODEX_HOME>/models_cache.json`. The test preload points it at an empty folder.
         */
        getModelsCachePathOverride: () => getTrimmed("GENESIS_TOOLS_CODEX_MODELS_CACHE"),
    },

    copilot: {
        getApiHome: () => getTrimmed("COPILOT_API_HOME"),
        getApiHomeEnvKey: () => (isNonEmpty("COPILOT_API_HOME") ? "COPILOT_API_HOME" : undefined),
    },

    aiProxy: {
        /**
         * Save the last failing ChatGPT subscription exchange under ~/.genesis-tools/ai-proxy/debug/: the request body
         * and the upstream error text, NOT redacted. The request headers (the Authorization token, the proxy key) stay
         * out, but a secret inside the body or repeated by the error is written as is, so the file is 0600 in a 0700
         * folder and is never safe to share without a search for secrets.
         */
        getDebugCapture: () => isFlag("AI_PROXY_DEBUG_CAPTURE"),
        /**
         * Save every exchange's full prompt + response under
         * ~/.genesis-tools/ai-proxy/transcripts/. On by default (this is a local
         * proxy and the transcripts are the only post-hoc debugging evidence);
         * set AI_PROXY_TRANSCRIPTS=0 to turn it off.
         *
         * Like the debug capture above, transcripts are NOT redacted: whatever
         * a prompt carried (file contents, keys pasted into a message, tool
         * arguments) lands on disk verbatim. The directory is created 0700 and
         * the files 0600, so this stays readable only by the running user.
         */
        getTranscripts: () => {
            const raw = getTrimmed("AI_PROXY_TRANSCRIPTS")?.toLowerCase();
            return raw !== "0" && raw !== "false" && raw !== "off";
        },
        /**
         * Which grok upstream serves Anthropic /v1/messages requests.
         * "responses" (default) translates to the /responses wire, which names
         * every parallel tool call; "shim" is the instant fallback to the
         * native /v1/messages passthrough with the routing-tag repair.
         */
        getGrokMessagesRoute: (): "responses" | "shim" =>
            getTrimmed("AI_PROXY_GROK_MESSAGES_ROUTE")?.toLowerCase() === "shim" ? "shim" : "responses",
        /**
         * Which path serves Anthropic /v1/messages for the Codex agent. "responses" (default) translates straight to
         * the WHAM Responses wire and carries encrypted reasoning across turns; "chat" restores the older hop through
         * the OpenAI chat shape, which has no slot for reasoning.
         */
        getCodexMessagesRoute: (): "responses" | "chat" =>
            getTrimmed("AI_PROXY_CODEX_MESSAGES_ROUTE")?.toLowerCase() === "chat" ? "chat" : "responses",
        /**
         * Test switch for the reasoning recall quest: "drop" sends every turn without the reasoning carried from
         * earlier turns (Codex and Grok reasoning items, Claude's earlier thinking blocks). Default "carry".
         */
        getReasoningReplay: (): "carry" | "drop" =>
            getTrimmed("AI_PROXY_REASONING_REPLAY")?.toLowerCase() === "drop" ? "drop" : "carry",
        /**
         * `reasoning.context: "all_turns"` for Codex models the catalog marks as Responses Lite. On by default;
         * AI_PROXY_CODEX_ALL_TURNS=0 turns it off, to measure what it costs.
         */
        getCodexAllTurns: () => {
            const raw = getTrimmed("AI_PROXY_CODEX_ALL_TURNS")?.toLowerCase();
            return raw !== "0" && raw !== "false" && raw !== "off";
        },
    },

    github: {
        getToken: () => getFirstValue(GITHUB_TOKEN_KEYS),
        getTokenEnvKey: () => getFirstEnvKey(GITHUB_TOKEN_KEYS),
        hasToken: () => getFirstValue(GITHUB_TOKEN_KEYS) !== undefined,
        // Copilot CLI uses this name explicitly — separate from generic GITHUB_TOKEN.
        getCopilotToken: () => getTrimmed("COPILOT_GITHUB_TOKEN"),
        getCopilotTokenEnvKey: () => (isNonEmpty("COPILOT_GITHUB_TOKEN") ? "COPILOT_GITHUB_TOKEN" : undefined),
    },

    sentry: {
        // sentry-cli's own variables, so a token already set up for sentry-cli works here as well.
        getAuthToken: () => getTrimmed("SENTRY_AUTH_TOKEN"),
        getUrl: () => getTrimmed("SENTRY_URL"),
        getOrg: () => getTrimmed("SENTRY_ORG"),
        getProject: () => getTrimmed("SENTRY_PROJECT"),
    },

    security: {
        // Base64 of the vault's 32-byte master key. The headless rung: launchd
        // daemons started before login and SSH sessions cannot reach the login
        // keychain, so they carry the key in the environment instead.
        getMasterKey: () => getTrimmed("GENESIS_TOOLS_MASTER_KEY"),
        getMasterKeyEnvKey: () => "GENESIS_TOOLS_MASTER_KEY" as const,
    },

    brave: createApiKeyAccessor(["BRAVE_API_KEY"]),

    google: {
        // GOOGLE_GENERATIVE_AI_API_KEY is what the bare @ai-sdk/google singleton
        // read on its own. It was therefore invisible to this facade and to every
        // config-based audit — and would have stopped working the moment the
        // singleton path went away. Naming it here keeps it alive and visible.
        ...createApiKeyAccessor(["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]),
        getRateLimitMs: () => parseIntEnv("GOOGLE_RATE_LIMIT_MS", 0),
    },

    hf: createApiKeyAccessor(HF_TOKEN_KEYS),

    ai: {
        openai: createApiKeyAccessor(["OPENAI_API_KEY"]),
        groq: createApiKeyAccessor(["GROQ_API_KEY"]),
        openrouter: createApiKeyAccessor(["OPENROUTER_API_KEY"]),
        anthropic: createApiKeyAccessor(["ANTHROPIC_API_KEY"]),
        jina: createApiKeyAccessor(["JINA_AI_API_KEY"]),
        assemblyai: createApiKeyAccessor(["ASSEMBLYAI_API_KEY"]),
        deepgram: createApiKeyAccessor(["DEEPGRAM_API_KEY"]),
        gladia: createApiKeyAccessor(["GLADIA_API_KEY"]),
        xai: createApiKeyAccessor(XAI_API_KEYS),

        /** Dynamic lookup for ask ProviderConfig.envKey and similar. */
        getByEnvKey: (key: EnvKey) => getTrimmed(key),

        listConfiguredEnvKeys: (keys: readonly EnvKey[]) => keys.filter((key) => isNonEmpty(key)),
    },

    tools: {
        // NOTE: this FALLS BACK to the user's home (in a test process to an empty folder, see
        // `userHome`), so it is never undefined. Asking it
        // "is a sandbox configured?" always answers yes — that bug let worktree
        // builds migrate the user's real config. Use hasExplicitHome() for that
        // question.
        getHome: () => getTrimmed("GENESIS_TOOLS_HOME") ?? userHome(),
        /** True only when GENESIS_TOOLS_HOME is actually set (a sandboxed root). */
        hasExplicitHome: () => isNonEmpty("GENESIS_TOOLS_HOME"),
        /**
         * The home whose `Applications` folder holds GenesisTools.app: GENESIS_TOOLS_APP_HOME, else the real home. It
         * does not follow GENESIS_TOOLS_HOME: a sandbox has data but no app of its own, and a window launched on one
         * built and registered a second app inside it (2026-11-07). The test preload points it at an empty folder.
         */
        getAppHome: () => getTrimmed("GENESIS_TOOLS_APP_HOME") ?? userHome(),
        /** fable-replace's own data root override (its journal lives under it); unset in normal use. */
        getFableReplaceHome: () => getTrimmed("FABLE_REPLACE_HOME"),
        /** Set by the GenesisTools.app launcher for its children: the TCC identity this process runs under. */
        getAppBundleId: () => getTrimmed("GENESIS_TOOLS_APP_BUNDLE_ID"),
        /** Set by the launcher beside the bundle id: the inode of the launcher binary this process tree runs under. */
        getAppInode: () => getTrimmed("GENESIS_TOOLS_APP_INODE"),
        /** GENESIS_TOOLS_NO_APP=1 runs tools straight from the terminal, without the GenesisTools.app launcher. */
        isAppLauncherDisabled: () => getRaw("GENESIS_TOOLS_NO_APP") === "1",
        /** codesign identity for the GenesisTools.app build; overrides the automatic Developer ID / Apple Development pick. */
        getCodesignIdentity: () => getTrimmed("GENESIS_TOOLS_CODESIGN_IDENTITY"),
        /** Set by `tools say` on the detached speaker it spawns: the call-log row that child reports its outcome to. */
        getSayCallId: () => getTrimmed("GENESIS_SAY_CALL_ID"),
        /** Set by `tools update` on the child it starts after the pull, so the steps after it run the new code. */
        isUpdatePostPull: () => getRaw("GENESIS_TOOLS_UPDATE_POST_PULL") === "1",
        /**
         * Opt out of the worktree migration guard for the deliberate post-merge
         * run. Read through the facade so `env.testing` overrides are seen; a
         * direct `process.env` read in the guard was invisible to them.
         */
        allowsRealMigration: () => getTrimmed("GENESIS_TOOLS_ALLOW_REAL_MIGRATION") === "1",
        getHomeEnvKey: () => (isNonEmpty("GENESIS_TOOLS_HOME") ? "GENESIS_TOOLS_HOME" : undefined),
        getPath: () => getTrimmed("GENESIS_TOOLS_PATH"),
        getRoot: () => getTrimmed("GENESIS_TOOLS_ROOT"),
        getCommands: () => getTrimmed("COMMANDS"),
        getMailEnvelopePath: () => getTrimmed("MAIL_ENVELOPE_PATH"),
        /** Set by GenesisTools.app per `tools` call: the id its app-perf.log line, the day log and profiling lines share. */
        getTraceId: () => getTrimmed("GENESIS_TOOLS_TRACE_ID"),
        /** The resident hub server (`tools hub serve`) drains and exits above this physical footprint, in MB; 0 = its default. */
        getHubServerMaxMb: () => parseIntEnv("GENESIS_HUB_SERVER_MAX_MB", 0),
        /** `GENESIS_HUB_SERVER=0` keeps a CLI command from asking the resident hub server first (the app's switch too). */
        hubServerEnabled: () => getTrimmed("GENESIS_HUB_SERVER") !== "0",
        getQdrantPort: () => parseIntEnv("GENESIS_QDRANT_PORT", 16_335),
        getQdrantGrpcPort: () => parseIntEnv("GENESIS_QDRANT_GRPC_PORT", 16_336),
        /** Comma-delimited capability filter for `tools claude mcp` (e.g. "question_answer,handoff"). */
        getMcpCapabilities: (): string[] | undefined => {
            const raw = getTrimmed("GENESIS_TOOLS_MCP_CAPABILITIES");
            if (raw === undefined) {
                return undefined;
            }

            const capabilities = raw
                .split(",")
                .map((c) => c.trim().toLowerCase())
                .filter((c) => c.length > 0);

            return capabilities.length > 0 ? capabilities : undefined;
        },
    },

    paths: {
        getHome: () => userHome(),
        getUserProfile: () => getTrimmed("USERPROFILE"),
        getShell: (fallback = "/bin/sh") => getWithDefault("SHELL", fallback),
        /** Claude Code's config dir override; when set, `.claude.json` lives at `<dir>/.claude.json`. */
        getClaudeConfigDir: () => getTrimmed("CLAUDE_CONFIG_DIR"),
        getHistfile: () => getTrimmed("HISTFILE"),
        getClarityProjectCwd: () => getTrimmed("CLARITY_PROJECT_CWD") ?? cwd(),
        /** Explicit path of the Azure DevOps tool's config.json (`AZURE_DEVOPS_CONFIG`). `--config` wins over it. */
        getAzureDevopsConfig: () => getTrimmed("AZURE_DEVOPS_CONFIG"),
        getAppData: () => getTrimmed("APPDATA"),
        /** Where `tools learn-from-fable bootstrap` proposes to put the pack repo. */
        getFablePackPath: () => getTrimmed("GT_FABLE_PACK_PATH"),
        /** bun's cache override (`BUN_INSTALL_CACHE_DIR`), read when `bun pm cache` cannot answer. */
        getBunInstallCacheDir: () => getTrimmed("BUN_INSTALL_CACHE_DIR"),
        /** bun's own directory (`BUN_INSTALL`, default `~/.bun`). */
        getBunInstall: () => getTrimmed("BUN_INSTALL"),
    },

    device: {
        getUser: () => getTrimmed("USER"),
        getLogname: () => getTrimmed("LOGNAME"),
        isRoot: () => getRaw("USER") === "root",
        /** Bundle id of the .app that launched this process tree (macOS sets it); the TCC client for CLI children. */
        getHostBundleIdentifier: () => getTrimmed("__CFBundleIdentifier"),
        getDarwinKitTimeoutMs: () => parseIntEnv("DARWINKIT_TIMEOUT_MS", 0),
        /** A graphical session a window can open on: X11 (`DISPLAY`) or Wayland (`WAYLAND_DISPLAY`). */
        hasGraphicalDisplay: () => Boolean(getTrimmed("DISPLAY") || getTrimmed("WAYLAND_DISPLAY")),
    },

    editor: {
        get: () => getFirstValue(EDITOR_KEYS),
        getEnvKey: () => getFirstEnvKey(EDITOR_KEYS),
        getVisual: () => getTrimmed("VISUAL"),
        getEditor: () => getTrimmed("EDITOR"),
    },

    locale: {
        getLang: () => getTrimmed("LANG"),
        getLcAll: () => getTrimmed("LC_ALL"),
        getLcTime: () => getTrimmed("LC_TIME"),
        getLcCtype: () => getTrimmed("LC_CTYPE"),
        getPreferred: () => getFirstValue(LOCALE_PREFERENCE_KEYS),
        getTerminalKeys: () => ["LANG", "LC_ALL", "LC_CTYPE"] as const,
    },

    profiling: {
        getProfile: () => getTrimmed("PROFILE"),
        getToStderr: () => getTrimmed("PROFILE_TO_STDERR"),
        getToFile: () => getTrimmed("PROFILE_TO_FILE"),
    },

    log: {
        /** Overrides the day-log directory for an isolated service. */
        getDirectory: () => getTrimmed("GENESIS_TOOLS_LOG_DIR"),
        isTrace: () => isFlag("LOG_TRACE"),
        isDebug: () => isFlag("LOG_DEBUG"),
        isSilent: () => isFlag("LOG_SILENT"),
        getConsoleLevel: () => getTrimmed("LOG_CONSOLE_LEVEL"),
        shouldIncludePid: () => isFlag("LOG_PID") || isFlag("DEBUG"),
        getDashboardPort: () => parseIntEnv("LOG_DASHBOARD_PORT", 7243),
        /** `GENESIS_TOOLS_NO_DAILY_COMPRESS=1`: the logger never starts the daily compression pass (`logger/daily-trigger.ts`). */
        isDailyCompressionDisabled: () => isFlag("GENESIS_TOOLS_NO_DAILY_COMPRESS"),
        // Generic DEBUG flag used outside logging (azure-devops stack traces, mcp-tsc, etc.)
        isDebugEnabled: () => {
            const raw = getTrimmed("DEBUG");
            return Boolean(raw) && !/^(0|false|off|no)$/i.test(raw ?? "");
        },
    },

    test: {
        shouldRunNetworkTests: () => isNonEmpty("RUN_NETWORK_TESTS"),
        // The same variables and the same on/off rule as the gates in src/utils/test/skip.ts, so RUN_E2E=1 and
        // RUN_INTEGRATION=1 turn on every such test, and "0" or "false" turns them off.
        shouldRunE2E: () => isOptIn("RUN_E2E"),
        shouldRunIntegration: () => isOptIn("RUN_INTEGRATION"),
        shouldSkipNetworkTests: () => isNonEmpty("SKIP_NETWORK_TESTS"),
        shouldRunLiveSmoke: () => isFlag("SHOPS_LIVE_SMOKE") || isFlag("RUN_LIVE_SMOKE"),
        shouldRunShopsLiveItesco: () => isFlag("SHOPS_LIVE_ITESCO"),
        getTestAudioFile: () => getTrimmed("TEST_AUDIO_FILE"),
        /** `GENESIS_TOOLS_WRITE_GOLDEN`: a golden-file test writes its files instead of comparing them. */
        shouldWriteGolden: () => isOptIn("GENESIS_TOOLS_WRITE_GOLDEN"),
        /**
         * `GENESIS_TOOLS_TEST_NOW`: an ISO instant a byte golden runs a child at, so a report that reads "today"
         * prints the same bytes on every day. Unset or unparseable: undefined, and the caller reads the real clock.
         */
        getFixedNow: (): Date | undefined => {
            const raw = getTrimmed("GENESIS_TOOLS_TEST_NOW");
            const at = raw ? Date.parse(raw) : Number.NaN;
            return Number.isFinite(at) ? new Date(at) : undefined;
        },
        /**
         * `GENESIS_TOOLS_TEST_WORKER_LOG`: where preload-test-worker-log.ts appends one JSON line per test
         * file start and end (worker, pid, the worker's live child processes). Unset: off. `1`: the
         * default path in the checkout. Read it with `bun scripts/test-worker-log.ts`.
         */
        getWorkerLog: () => getTrimmed("GENESIS_TOOLS_TEST_WORKER_LOG"),
        /** `BUN_TEST_WORKER_ID`: which `bun test --parallel` worker runs this file; unset in a serial run. */
        getWorkerId: () => getTrimmed("BUN_TEST_WORKER_ID"),
        isOllamaTest: () => isNonEmpty("TEST_OLLAMA"),
        isTvNetTests: () => isNonEmpty("TV_NET_TESTS"),
        /**
         * Opt a test process OUT of the throwaway `~/.genesis-tools` sandbox that
         * `preload-test-sandbox` installs. Nothing in the suite should need it.
         */
        allowsRealHome: () => isFlag(ALLOW_REAL_HOME_FLAG),
        /** `HARNESS_ORACLE=go`: the agent-harness twins run against the upstream Go coordinator. */
        isHarnessOracle: () => getTrimmed("HARNESS_ORACLE") === "go",
        /** `HARNESS_ORACLE_TRACE=1`: the oracle bridge prints every envelope to stderr. */
        isHarnessOracleTrace: () => isFlag("HARNESS_ORACLE_TRACE"),
        /**
         * Local clone of unreallabsai/unreal-agent that `scripts/agent-harness-reconcile.ts` reads
         * when no `--clone` is passed. Unset means there is no default: where a developer keeps
         * clones is their own layout, never a path in a public source file.
         */
        getHarnessUpstreamClone: () => getTrimmed("GENESIS_TOOLS_UNREAL_AGENT_CLONE"),
    },

    // Client-safe domains are defined once in @app/utils/env.client and re-exposed here.
    dashboard: envClient.dashboard,

    workos: {
        getApiKey: () => getTrimmed("WORKOS_API_KEY"),
        getClientId: () => getTrimmed("WORKOS_CLIENT_ID"),
        getRedirectUri: () => getTrimmed("WORKOS_REDIRECT_URI"),
        getCookiePassword: () => getTrimmed("WORKOS_COOKIE_PASSWORD"),
    },

    doctor: {
        /**
         * Extra checkout roots for the dev-caches and temp-leaks analyzers, colon
         * separated, `~` allowed. Roots are otherwise discovered from the git
         * checkouts under `~` (src/doctor/lib/dev-roots.ts); name one here when
         * the walk does not reach it.
         */
        getDevCacheRoots: () =>
            getTrimmed("GENESIS_TOOLS_DEV_CACHE_ROOTS")
                ?.split(":")
                .map((root) => root.trim())
                .filter((root) => root.length > 0) ?? [],
        /**
         * The scratch root coding agents write into, one folder per project and
         * then per session (for example `/tmp/cc`). Unset: the temp-leaks
         * scratch rules are off, because no standard tool writes such a root.
         */
        getAgentScratchRoot: () => getTrimmed("GENESIS_TOOLS_AGENT_SCRATCH_ROOT"),
        /**
         * Folder names under `/tmp` that hold items moved aside instead of
         * deleted, colon separated, `*` matching any run of characters (for
         * example `disk-reclaim-*`). GenesisTools' own move-aside folders are
         * always included; unset adds none.
         */
        getMovedAsideGlobs: () =>
            getTrimmed("GENESIS_TOOLS_MOVED_ASIDE_GLOBS")
                ?.split(":")
                .map((glob) => glob.trim())
                .filter((glob) => glob.length > 0) ?? [],
    },

    jenkins: {
        getUrl: () => getWithDefault("JENKINS_URL", ""),
        getUser: () => getWithDefault("JENKINS_USER", ""),
        getToken: () => getWithDefault("JENKINS_TOKEN", ""),
        getTlsAcceptUnauthorized: () => getTrimmed("JENKINS_TLS_ACCEPT_UNAUTHORIZED"),
    },

    shops: {
        getSecretKeyPath: () => getTrimmed("SHOPS_SECRET_KEY_PATH"),
        getAlbertPersistedQueryHashesJson: () => getTrimmed("ALBERT_PERSISTED_QUERY_HASHES_JSON"),
        isLiveSmoke: () => isFlag("SHOPS_LIVE_SMOKE"),
        isLiveItesco: () => isFlag("SHOPS_LIVE_ITESCO"),
    },

    tradingview: {
        getCookie: () => getTrimmed("TRADINGVIEW_COOKIE"),
        getSessionId: () => getTrimmed("TRADINGVIEW_SESSIONID"),
        getSessionIdSign: () => getTrimmed("TRADINGVIEW_SESSIONID_SIGN"),
        getUserId: () => getTrimmed("TRADINGVIEW_USER_ID"),
        getUsername: () => getTrimmed("TRADINGVIEW_USERNAME"),
    },

    pool: {
        /** `GT_POOL=off`: the commands of this process tree never ask for a turn. */
        isForcedOff: () => getTrimmed("GT_POOL")?.toLowerCase() === "off",
        /** `GT_POOL_JOB=<pid>.<session>`: a process above this one has its turn, or is a server outside the pool. */
        getJob: (): { pid: number; session: string } | null => {
            const match = /^(\d+)\.(.*)$/.exec(getTrimmed("GT_POOL_JOB") ?? "");
            return match ? { pid: Number(match[1]), session: match[2] } : null;
        },
        /** `GT_POOL_CORES`: the number of workers that the pool gave to the job above. */
        getCores: (): number | null => {
            const cores = Number(getTrimmed("GT_POOL_CORES"));
            return Number.isInteger(cores) && cores > 0 ? cores : null;
        },
    },

    power: {
        /** `GT_POWER=off` opens every power gate: the rules hold nothing for this process tree. */
        isForcedOff: () => getTrimmed("GT_POWER")?.toLowerCase() === "off",
        getForceEnvKey: () => "GT_POWER" as const,
        /**
         * `GT_POWER_DECIDED=<gate>@<epoch ms>`: the first gate of this unit of work already decided, so a nested gate
         * runs without asking again. Null when unset or malformed.
         */
        getOuterDecision: (): { gate: string; at: number } | null => {
            const raw = getTrimmed("GT_POWER_DECIDED");
            const match = raw ? /^(.+)@(\d+)$/.exec(raw) : null;
            if (!match) {
                return null;
            }

            return { gate: match[1], at: Number(match[2]) };
        },
        getDecidedEnvKey: () => "GT_POWER_DECIDED" as const,
        /** `CI` is set (and not "0" or "false"): every power gate runs, and the metrics still record. */
        isCi: () => isOptIn("CI"),
    },

    agents: {
        verifyChangesWindow: () => isFlag("GENESIS_TOOLS_CHANGES_VERIFY"),
        /** GENESIS_TOOLS_CHANGES_READ_ONLY=1: a changes audit or benchmark reads the saved facts and writes none. */
        isChangesReadOnly: () => isFlag("GENESIS_TOOLS_CHANGES_READ_ONLY"),
        /** AGENTS_HOOKS_DISABLE=1 is the emergency stop: every `tools agents` hook exits 0 at once. */
        areHooksDisabled: () => getRaw("AGENTS_HOOKS_DISABLE") === "1",
        /** GENESIS_TOOLS_AGENT names the agent of this session (for example `Fable`, `Codex`), for tools that sign its work. */
        getName: () => getTrimmed("GENESIS_TOOLS_AGENT"),
        /** CLAUDE_ENV_FILE: Claude Code runs its lines before each later shell command of the session. SessionStart only. */
        getClaudeEnvFile: () => getTrimmed("CLAUDE_ENV_FILE"),
    },

    task: {
        getConfigPath: () => getTrimmed("TASK_CONFIG_PATH"),
        isDetachedWorker: () => isFlag("TASK_RUN_WORKER"),
        getWorkerEnvKey: () => "TASK_RUN_WORKER" as const,
    },

    question: {
        getConfigPath: () => getTrimmed("QUESTION_CONFIG_PATH"),
        getLogBase: () => getTrimmed("QUESTION_LOG_BASE"),
    },

    boards: {
        /** Test/tooling override for the boards SQLite path (e.g. ":memory:"). */
        getDbPath: () => getTrimmed("BOARDS_DB_PATH"),

        /** Listener lease TTL override in ms. */
        getListenerTtlMs: () => {
            const raw = getTrimmed("BOARDS_LISTENER_TTL_MS");
            const n = raw ? Number(raw) : Number.NaN;
            return Number.isFinite(n) && n > 0 ? n : undefined;
        },
    },

    ask: {
        getConversationsDir: () => getTrimmed("ASK_CONVERSATIONS_DIR"),
    },

    node: {
        ...envClient.node,
        /** `NODE_EXTRA_CA_CERTS`: a PEM file that Bun and Node trust on top of their bundled roots. */
        getExtraCaCerts: () => getTrimmed("NODE_EXTRA_CA_CERTS"),
        /**
         * Sets NODE_ENV to `value` only when it is not already set. Ink CLI entries call
         * this before importing ink/react so those packages' own `process.env.NODE_ENV
         * === "production"` check (read at require time) picks the production build
         * instead of the slower, warning-noisy development one — but only when nothing
         * upstream already decided (a developer running NODE_ENV=development, `bun
         * test`'s NODE_ENV=test). See #446 item 4.
         */
        setDefaultEnv: (value: "production" | "development" | "test"): void => {
            if (process.env.NODE_ENV === undefined) {
                process.env.NODE_ENV = value;
            }
        },
    },

    youtube: {
        ...envClient.youtube,
        /**
         * Optional per-user service key(s) for the YouTube API server. A
         * comma-separated list — one key per user. When unset the server stays
         * open (localhost development is unaffected).
         */
        getServiceKey: () => getTrimmed("YOUTUBE_SERVICE_KEY"),
        /**
         * Bind host for the YouTube API server. Defaults to loopback so a VPS
         * deploy is not publicly reachable except through the reverse proxy; set
         * `0.0.0.0` (or a LAN IP) to expose it directly.
         */
        getHost: () => getWithDefault("YOUTUBE_HOST", "127.0.0.1"),
        /**
         * Enables the dev-only Stripe stand-in top-up endpoint
         * (POST /api/v1/users/topup). Off by default so a deployed server
         * never mints credits outside real billing; set to `1` locally.
         */
        isDevTopupAllowed: () => isFlag("YOUTUBE_ALLOW_DEV_TOPUP"),
    },

    spotify: {
        ...envClient.spotify,
        /** Override the profile registry path (tests point this at a temp dir). */
        getConfigPath: () => getTrimmed("SPOTIFY_CONFIG_PATH"),
        /** Override the parsed-history cache directory. */
        getCacheDir: () => getTrimmed("SPOTIFY_CACHE_DIR"),
        /** Default profile when no `--profile` is passed. */
        getProfile: () => getTrimmed("SPOTIFY_PROFILE"),
        /** Last.fm API key; without it the enricher scrapes the public tag page. */
        getLastfmApiKey: () => getTrimmed("LASTFM_API_KEY"),
        /** Where a first run looks for `streaming-history/` and `data/` before ~/Documents. */
        getExportDir: () => getTrimmed("SPOTIFY_EXPORT_DIR"),
        /** CDP endpoint of the logged-in browser `play run` drives (default http://127.0.0.1:9222). */
        getBrowserUrl: () => getTrimmed("SPOTIFY_BROWSER_URL"),
    },

    work: envClient.work,

    db: envClient.db,

    // Generic Stripe accessors only — which env var maps to which product/price
    // is domain-specific and lives with the caller (e.g. youtube's billing.ts).
    stripe: {
        getSecretKey: () => getTrimmed("STRIPE_SECRET_KEY"),
        getWebhookSecret: () => getTrimmed("STRIPE_WEBHOOK_SECRET"),
    },

    testing: {
        snapshot: snapshotEnv,
        restore: restoreEnv,
        set: setEnv,
        unset: unsetEnv,
        withOverrides: withEnvOverrides,
    },
} as const;

export type Env = typeof env;
