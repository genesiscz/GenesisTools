/** Scope names tools already pass to `profiler.scope()`. `--scopes` help lists these. */
export const PROFILER_SCOPE_NAMES = [
    // One line per `tools` command run (runTool): wall time from process start, CPU, peak memory, caller.
    "cli",
    "claude-history",
    "agent-sessions",
    "session-changes",
    "agent-history",
    "codex-run",
    "codex-account",
    "du",
    "du.engine",
    "du.bun",
    "du.ffi",
    "du.cli",
    "clones",
    "teams",
    "meetings-suggest",
    "meetings-parts",
    "hub-agents",
    // One line per call the resident hub server answers: the door, its exit code, wall time and process CPU.
    "hub-server",
    // One `tools ai usage poll-daemon` tick by phase: account poll, notifications, warmups, session rows.
    "ai-usage",
    "widget",
    "video",
    // `tools hub pr *` phases; with spawn, forge-http and cache below, the hub's PR calls end to end.
    "hub-pr",
    // `tools hub timeline`: the page, each repository's commit read, and the cherry-pick fold with its patch-ids.
    "hub-timeline",
    // Every child process an Executor runs (git, gh, glab), with its exit code.
    "spawn",
    // Every GitHub (octokit) and GitLab HTTP request: method, URL without credentials, status.
    "forge-http",
    // Every `cached()` lookup: hit, or miss and why.
    "cache",
    "database-snapshot",
    "claude-cmux-tree",
    "claude-cmux-open",
    "claude-sessions",
    "claude-usage",
    // `tools ai-spend`: pricing, per-source transcript loading, aggregation and rendering.
    "ai-spend",
    "cmux",
    "tmux",
    "route",
    "pipeline",
    "ai-proxy",
    "ttyd",
    "ts",
    // `tools ts sourcemaps`: discovery, snapshot, builds, token ranking, alignment and each resolver.
    "sourcemaps",
    "macos-mail",
    "chrome-devtools",
    "jev-listen",
    "jev-route",
    "jev-compact",
    "jev-observe",
    "jev-loop",
    "jev-watch",
    "jev-verify",
    "jev-browser",
    "jev-arena",
    "jev-experiment",
    "jev-evaluate",
    "jev-probably",
    "jev-grep",
    "repo-context",
    // Each model call through the shared core (`src/utils/ai/core/call.ts`): one line per chat or structured answer.
    "ai-core",
    // Every agent-context gatherer (runtime context, host, say caller, failure caller, gateway peer, hook payload): one line per call.
    "agent-context",
    // `tools metrics` service: each spool drain, ingest batch, query and events read.
    "metrics",
    // One line per phase of a live control turn: capture, grounding, model, validation, dispatch.
    "control-live",
    "control-native",
    "control-overlay",
    "control-simulator",
    "stt",
    "tts",
    // Power signals: one line per reading of the signals a power rule needs (`src/utils/macos/power.ts`).
    "power",
] as const;

export const PROFILING_DETAIL_VALUES = ["phases", "all"] as const;

export type KnownProfilerScope = (typeof PROFILER_SCOPE_NAMES)[number];

/**
 * Derived from the array, never written out twice. A hand-written union drifts
 * silently: `satisfies readonly ProfilingDetail[]` rejects an array entry that
 * is not in the union, but nothing catches a union member missing from the
 * array, so `--detail` would stop offering a value that still typechecks
 * everywhere (PR #343 review t13).
 */
export type ProfilingDetail = (typeof PROFILING_DETAIL_VALUES)[number];
