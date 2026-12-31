/**
 * Central registry of GenesisTools-owned localhost binds.
 *
 * - `DASHBOARDS` — browser UIs (Vite etc.), consumed by DashboardApp launchers.
 * - `WEB_SERVICES` — non-UI HTTP/API/extension listeners (youtube server, ai-proxy, …).
 *
 * Every entry has a `matchProcess` callback so port scanners can verify the live
 * process is really this app (not a stolen port). Invariant: every `port` is unique
 * across BOTH registries — `findPortConflicts()` asserts this.
 */

import {
    aiProxyServeCommand,
    artifactKitGalleryCommand,
    artifactLibraryUpCommand,
    clarityUiCommand,
    claudeHistoryDashboardCommand,
    dashboardCommand,
    debuggingMasterDashboardServeCommand,
    debuggingMasterDashboardServeOpenCommand,
    devDashboardCloudCommand,
    devDashboardCommand,
    jevDashboardCommand,
    mcpManagerAuthLoginCommand,
    mcpManagerGatewayStartCommand,
    monitorCommand,
    monitorServerUpCommand,
    monitorUiCommand,
    reasDashboardCommand,
    shopsUiCommand,
    spotifyUiCommand,
    taskDashboardOpenCommand,
    telegramBotWebhookStartCommand,
    telegramBotWebhookTunnelCommand,
    workDashboardCommand,
    workServeCommand,
    youtubeExtensionDevCommand,
    youtubeServerCommand,
    youtubeUiCommand,
} from "@genesiscz/utils/genesis-tools/tools/services";

export type DashboardAuth = "none" | "workos" | "basic-auth";

export type DashboardTech = "vite+tanstack-start" | "vite+tanstack-router" | "vite+tanstack-start+nitro" | "vite";

export type WebServiceKind = "http-api" | "extension" | "proxy" | "other";

/** Look a dashboard wears by default; `native` = no shared theme class. See `@ui/theme/dashboard-theme`. */
export type DashboardThemeName = "native" | "cyberpunk" | "gold-bento" | "ember";

/** Live process fields available when matching a listening port. */
export interface PortMatchContext {
    readonly port: number;
    /** Short process name (lsof COMMAND or basename of argv0). */
    readonly command: string;
    /** Full argv from `ps`, when resolved. */
    readonly fullCommand?: string;
    /** Process cwd, when resolved. */
    readonly cwd?: string;
}

/**
 * Return true if the live process is really this registered app.
 * Port identity is checked by the caller; this only validates process shape.
 */
export type PortProcessMatcher = (ctx: PortMatchContext) => boolean;

/** Shared fields for dashboards and web services. */
export interface PortRegistryBase {
    /** Stable short id (also the registry key). */
    readonly key: string;
    /** Human-facing title (shown in port scanners). */
    readonly name: string;
    /** One-line description of what it does. */
    readonly description: string;
    /** Default localhost port. Must be unique across DASHBOARDS + WEB_SERVICES. */
    readonly port: number;
    /** Exact CLI command that launches it, or `null` if none. */
    readonly launch: string | null;
    /** Where/how the port can be overridden (env var, CLI flag, or none). */
    readonly portOverride: { readonly env?: string; readonly flag?: string } | null;
    /** Anything noteworthy. */
    readonly note?: string;
    /**
     * May a PLAIN browser navigation (the address bar, a page moving the top frame) start this server? Absent
     * means no. Only the literal `true` on an entry counts: never inferred from "it is a dashboard" or "it has a
     * launch command". An external click (the OS handler) is a different trigger and ignores this flag. The browser
     * extension downloads it per port and ensures only when it is true, for both `http://localhost:<port>` and the
     * dashboard-name spelling. The long name says why it is off by default: ai-proxy holds accounts and billing,
     * mcp-gateway holds upstream OAuth (handoff h_ch1jao9c, 2026-10-20).
     */
    readonly allowExecuteByPlainBrowserNavigationMightBeDangerous?: boolean;
    /**
     * Verify the live process is this app. Called only when `ctx.port === entry.port`.
     * Prefer path/argv needles over bare package names.
     */
    readonly matchProcess: PortProcessMatcher;
}

export interface DashboardEntry extends PortRegistryBase {
    /** Dev-server bind address. Default 127.0.0.1 when omitted. */
    readonly bindHost?: "127.0.0.1" | "0.0.0.0";
    /**
     * Whether the dev server passes `--strictPort` (a port clash is then a
     * hard crash rather than an auto-increment).
     */
    readonly strictPort: boolean;
    readonly tech: DashboardTech;
    readonly auth: DashboardAuth;
    /** Default look. Change it here to move one dashboard to another theme. Omitted = `native`. */
    readonly theme?: DashboardThemeName;
}

export interface WebServiceEntry extends PortRegistryBase {
    readonly serviceKind: WebServiceKind;
}

// ---------------------------------------------------------------------------
// Match helpers (reusable needles for matchProcess)
// ---------------------------------------------------------------------------

function haystack(ctx: PortMatchContext): string {
    return `${ctx.fullCommand ?? ""} ${ctx.cwd ?? ""} ${ctx.command}`.toLowerCase();
}

/** True if haystack contains every needle (AND). */
export function matchAll(...needles: string[]): PortProcessMatcher {
    const lower = needles.map((n) => n.toLowerCase());
    return (ctx) => {
        const h = haystack(ctx);
        return lower.every((n) => h.includes(n));
    };
}

/** True if haystack contains at least one needle (OR). */
export function matchAny(...needles: string[]): PortProcessMatcher {
    const lower = needles.map((n) => n.toLowerCase());
    return (ctx) => {
        const h = haystack(ctx);
        return lower.some((n) => h.includes(n));
    };
}

/**
 * Process lives under the GenesisTools monorepo tree AND matches any of `toolNeedles`.
 * Primary verifier for repo-owned tools.
 */
export function matchGenesisTool(...toolNeedles: string[]): PortProcessMatcher {
    const tools = toolNeedles.map((n) => n.toLowerCase());
    return (ctx) => {
        const h = haystack(ctx);
        const underRepo =
            h.includes("/genesistools/") ||
            h.includes("/genesistools ") ||
            h.endsWith("/genesistools") ||
            h.includes("\\genesistools\\") ||
            h.includes("/genesis-tools/");
        if (!underRepo) {
            return false;
        }

        if (tools.length === 0) {
            return true;
        }

        return tools.some((n) => h.includes(n));
    };
}

// ---------------------------------------------------------------------------
// Dashboards (browser UIs)
// ---------------------------------------------------------------------------

export const DASHBOARDS = {
    artifact: {
        key: "artifact",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "Artifact Server",
        description: "On-the-fly dashboards from any folder of loose HTML/TSX/MD artifacts.",
        port: 3076,
        strictPort: false,
        // A service start has no useful working folder (GenesisTools.app runs it in `/`), so it serves the shipped gallery.
        launch: artifactKitGalleryCommand(),
        portOverride: { flag: "--port" },
        tech: "vite",
        auth: "none",
        note: "Serves arbitrary registered folders; registry at ~/.genesis-tools/artifact/registry.json.",
        matchProcess: matchGenesisTool("src/artifact", "artifact serve"),
    },
    "artifact-library": {
        key: "artifact-library",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "Artifact Library",
        description: "ONE server for every registered artifact folder (/a/<name>/ mounts).",
        port: 3096,
        strictPort: true,
        launch: artifactLibraryUpCommand(),
        portOverride: { flag: "--port" },
        tech: "vite",
        auth: "none",
        matchProcess: matchGenesisTool("artifact library", "src/artifact"),
    },
    jev: {
        key: "jev",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Jev Lab",
        description: "Evaluation, generation, arena and native control workbench.",
        port: 3088,
        bindHost: "127.0.0.1",
        strictPort: false,
        launch: jevDashboardCommand(),
        portOverride: { flag: "--port" },
        tech: "vite",
        auth: "none",
        matchProcess: matchGenesisTool("src/jev/dashboard", "jev dashboard"),
    },
    "claude-history": {
        key: "claude-history",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Claude History Browser",
        description: "Search & browse Claude Code conversation history.",
        port: 3069,
        strictPort: false,
        launch: claudeHistoryDashboardCommand(),
        portOverride: { flag: "-p, --port" },
        tech: "vite+tanstack-start",
        auth: "none",
        matchProcess: matchGenesisTool("claude-history", "claude/history", "history dashboard"),
    },
    // Not `dashboard`: that short name is free for a user's own alias (the browser router's
    // `dashboard-names` preset turns every key here into a host).
    "personal-dashboard": {
        key: "personal-dashboard",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "Personal Dashboard",
        description: "Tasks, timers, activity log, focus modes.",
        port: 3000,
        strictPort: false,
        launch: dashboardCommand(),
        portOverride: { flag: "-p, --port" },
        tech: "vite+tanstack-start+nitro",
        auth: "workos",
        note: "Launcher wrapper (PM2 + deps); 3000 is the launcher port.",
        matchProcess: matchGenesisTool("src/dashboard", dashboardCommand(), "/dashboard/"),
    },
    "dev-dashboard": {
        key: "dev-dashboard",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "Dev Dashboard",
        description: "Obsidian vault + ttyd terminal + cmux multiplexer.",
        port: 3042,
        bindHost: "0.0.0.0",
        strictPort: true,
        launch: devDashboardCommand(),
        portOverride: { env: "DEV_DASHBOARD_PUBLIC_PORT" },
        tech: "vite+tanstack-start",
        auth: "basic-auth",
        note: "Front-proxy: Bun.serve on 3042 bridges to Vite on a random loopback port (WebSocket support).",
        matchProcess: matchGenesisTool("dev-dashboard"),
    },
    clarity: {
        key: "clarity",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Clarity Timelog",
        description: "Azure DevOps ↔ CA PPM Clarity timesheet sync.",
        port: 3071,
        strictPort: false,
        launch: clarityUiCommand(),
        portOverride: null,
        tech: "vite+tanstack-start",
        auth: "none",
        matchProcess: matchGenesisTool("clarity"),
    },
    reas: {
        key: "reas",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "REAS Analyzer",
        description: "Real-estate investment analysis (reas.cz + Sreality + MF cenová mapa).",
        port: 3072,
        strictPort: true,
        launch: reasDashboardCommand(),
        portOverride: { flag: "--dashboard-port" },
        tech: "vite+tanstack-start",
        auth: "none",
        note: "Port sourced from this registry (vite.config.ts).",
        matchProcess: matchGenesisTool("reas"),
    },
    shops: {
        key: "shops",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Shops CZ",
        description: "Czech e-shop price intelligence — watchlist, alerts, observability.",
        port: 3073,
        strictPort: true,
        launch: shopsUiCommand(),
        portOverride: null,
        tech: "vite+tanstack-start",
        auth: "none",
        matchProcess: matchGenesisTool("shops"),
    },
    youtube: {
        key: "youtube",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "YouTube Web UI",
        description: "Browse, search & analyze YouTube videos, channels, transcripts.",
        port: 3074,
        strictPort: true,
        launch: youtubeUiCommand(),
        portOverride: { env: "YOUTUBE_UI_PORT", flag: "--port" },
        tech: "vite+tanstack-router",
        auth: "none",
        note: "Moved 3072 → 3074 to resolve the reas conflict. Port sourced from this registry.",
        matchProcess: matchGenesisTool("youtube/ui", "youtube ui", "src/youtube/ui"),
    },
    spotify: {
        key: "spotify",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Spotify Listening",
        description: "Listening analytics over your own export, plus two-person taste compatibility.",
        port: 3075,
        bindHost: "127.0.0.1",
        strictPort: true,
        launch: spotifyUiCommand(),
        portOverride: { env: "SPOTIFY_UI_PORT" },
        tech: "vite+tanstack-start",
        auth: "none",
        note: "Reads local files only (streaming-history export + harvested library). Loopback-bound: no auth, and the payloads are one person's whole listening history. Port sourced from this registry.",
        matchProcess: matchGenesisTool("spotify/ui", "spotify ui", "src/spotify/ui"),
    },
    monitor: {
        key: "monitor",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "cyberpunk",
        name: "Monitor",
        description: "Uptime watchers for websites, status pages and AI providers.",
        port: 3077,
        bindHost: "127.0.0.1",
        strictPort: true,
        launch: monitorUiCommand(),
        portOverride: null,
        tech: "vite+tanstack-router",
        auth: "none",
        note: "Vite proxies /api to the monitor server (9878). Port sourced from this registry.",
        matchProcess: matchGenesisTool("monitor/ui", "monitor ui", "src/monitor/ui"),
    },
    work: {
        key: "work",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        theme: "native",
        name: "Work",
        description: "Project manager over the work store: tree, list, board, timeline and item detail.",
        port: 3078,
        bindHost: "127.0.0.1",
        strictPort: true,
        launch: workDashboardCommand(),
        portOverride: { env: "WORK_UI_PORT" },
        tech: "vite+tanstack-start",
        auth: "none",
        note: "Reads and writes the work store through the method table the CLI uses. Loopback-bound: no auth, and a write is the owner's. Port sourced from this registry.",
        matchProcess: matchGenesisTool("work/ui", "work dashboard", "src/work/ui", "src/work/lib/server/dashboard"),
    },
    "debugging-master": {
        key: "debugging-master",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "Log Viewer (dbg + task)",
        description: "Unified live log dashboard for debugging-master and task sessions.",
        port: 7243,
        strictPort: false,
        launch: debuggingMasterDashboardServeCommand(),
        portOverride: { flag: "--port" },
        tech: "vite",
        auth: "none",
        note: `Shared by \`${taskDashboardOpenCommand()}\` and \`${debuggingMasterDashboardServeOpenCommand()}\` (latter via the DashboardApp commander).`,
        matchProcess: matchGenesisTool("debugging-master", "log-dashboard", "task/dashboard"),
    },
    "dev-dashboard-cloud": {
        key: "dev-dashboard-cloud",
        allowExecuteByPlainBrowserNavigationMightBeDangerous: true,
        name: "DevDashboard Cloud",
        description: "Managed-tier marketing landing + signup + customer dashboard (provisioning, billing).",
        port: 7251,
        strictPort: false,
        launch: devDashboardCloudCommand(),
        portOverride: { env: "DD_CLOUD_PORT", flag: "-p, --port" },
        tech: "vite+tanstack-start+nitro",
        auth: "none",
        note: "Auth is Better-Auth + SQLite. App in DevDashboard/cloud/web.",
        matchProcess: matchGenesisTool("dev-dashboard-cloud", "devdashboard/cloud", "dd_cloud"),
    },
} as const satisfies Record<string, DashboardEntry>;

export type DashboardKey = keyof typeof DASHBOARDS;

// ---------------------------------------------------------------------------
// Web services (non-UI HTTP / extension / proxy)
// ---------------------------------------------------------------------------

export const WEB_SERVICES = {
    "dev-dashboard-share-server": {
        key: "dev-dashboard-share-server",
        name: "Publish server",
        description: "Publish server for note snapshots at /md/<id> and artifacts at /artifact/<id>.",
        port: 3044,
        launch: null,
        portOverride: { flag: "--port" },
        serviceKind: "http-api",
        note: "The dev-dashboard share-server serve command; SHARE_SERVER_PORT in src/dev-dashboard/commands/share-server.ts.",
        matchProcess: ({ fullCommand, command }) =>
            /(?:^|[\s/\\])src[/\\]dev-dashboard[/\\]index\.ts["']?\s+share-server\s+serve(?:\s|$)/i.test(
                fullCommand ?? command
            ),
    },
    "youtube-server": {
        key: "youtube-server",
        name: "YouTube Server",
        description: "YouTube tool backend API + pipeline (Bun).",
        // Was 9876 until 2026-10-04: Blender MCP listens on 9876 by default, and whichever started
        // second failed to bind. A saved `apiPort` of 9876 is read as this port (youtube/lib/config.ts).
        port: 9886,
        launch: youtubeServerCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "http-api",
        note: "Read by src/youtube/lib/server/app.ts and the youtube config defaults.",
        matchProcess: matchGenesisTool("youtube/lib/server", "youtube/server", "src/youtube/lib/server"),
    },
    "youtube-extension": {
        key: "youtube-extension",
        name: "YouTube Extension",
        description: "Chrome extension dev reload / bridge port.",
        port: 9877,
        launch: youtubeExtensionDevCommand(),
        portOverride: null,
        serviceKind: "extension",
        note: "DEV_RELOAD_PORT in src/youtube/commands/extension.ts.",
        matchProcess: matchGenesisTool("youtube", "extension"),
    },
    "monitor-server": {
        key: "monitor-server",
        name: "Monitor Server",
        description: `Watcher scheduler + HTTP/WebSocket API for \`${monitorCommand()}\` (Bun).`,
        port: 9878,
        launch: monitorServerUpCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "http-api",
        note: "Default in src/monitor/lib/server/app.ts.",
        matchProcess: matchGenesisTool("monitor/lib/server", "src/monitor/lib/server"),
    },
    "ai-proxy": {
        key: "ai-proxy",
        name: "AI Proxy",
        description: "Local multi-provider AI proxy (billing, accounts, tunnel).",
        port: 8317,
        launch: aiProxyServeCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "proxy",
        note: "Default listen.port in ai-proxy config-store.",
        matchProcess: matchGenesisTool("ai-proxy"),
    },
    "mcp-gateway": {
        key: "mcp-gateway",
        name: "MCP Auth Gateway",
        description: "Loopback MCP reverse proxy that owns upstream OAuth for remote servers.",
        port: 8318,
        launch: mcpManagerGatewayStartCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "proxy",
        note: "Bind 127.0.0.1 only. Local header X-Genesis-Mcp-Gateway. Default in mcp-manager gateway.listen.",
        matchProcess: matchGenesisTool("mcp-manager", "mcp-gateway"),
    },
    "telegram-webhook": {
        key: "telegram-webhook",
        name: "Telegram Webhook",
        description: "Loopback receiver for Telegram bot updates, reached through the public tunnel.",
        port: 8319,
        launch: telegramBotWebhookStartCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "http-api",
        note: `Bind 127.0.0.1 only. The tunnel rule for the webhook path points here (\`${telegramBotWebhookTunnelCommand()}\`).`,
        matchProcess: matchGenesisTool("telegram-bot"),
    },
    "work-server": {
        key: "work-server",
        name: "Work Server",
        description: "The work store as a server for people: the HTTP door, the people entry and the web client.",
        port: 3079,
        launch: workServeCommand(),
        portOverride: { flag: "--port" },
        serviceKind: "http-api",
        note: "The work tool's serve command; --port is saved as listen.port in work/server/config.json. Binds 127.0.0.1 unless the config names another host (put it behind an https proxy).",
        matchProcess: ({ fullCommand, command }) =>
            /(?:^|[\s/\\])src[/\\]work[/\\]index\.ts["']?\s+serve(?:\s|$)/i.test(fullCommand ?? command),
    },
    "mcp-oauth-callback": {
        key: "mcp-oauth-callback",
        name: "MCP OAuth Callback",
        description: "Loopback OAuth redirect for MCP servers with a pre-registered app (no dynamic registration).",
        port: 8320,
        launch: null,
        portOverride: null,
        serviceKind: "other",
        note: `Bound only while ${mcpManagerAuthLoginCommand()} waits for the browser. The provider app must list http://127.0.0.1:8320/callback exactly.`,
        matchProcess: matchGenesisTool("mcp-manager"),
    },
} as const satisfies Record<string, WebServiceEntry>;

export type WebServiceKey = keyof typeof WEB_SERVICES;

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

export type RegistryEntry = DashboardEntry | WebServiceEntry;

export function getDashboard(key: DashboardKey): DashboardEntry {
    return DASHBOARDS[key];
}

export function listDashboards(): readonly DashboardEntry[] {
    return Object.values(DASHBOARDS);
}

export function getWebService(key: WebServiceKey): WebServiceEntry {
    return WEB_SERVICES[key];
}

export function listWebServices(): readonly WebServiceEntry[] {
    return Object.values(WEB_SERVICES);
}

/** Every registered port entry (dashboards + web services). */
export function listPortRegistry(): readonly RegistryEntry[] {
    return [...listDashboards(), ...listWebServices()];
}

const REGISTRY_BY_PORT: ReadonlyMap<number, RegistryEntry> = new Map(listPortRegistry().map((e) => [e.port, e]));

export function registryEntryForPort(port: number): RegistryEntry | null {
    return REGISTRY_BY_PORT.get(port) ?? null;
}

/**
 * If `port` is registered AND `matchProcess` accepts the live process, return the entry.
 * Port-only hits without process match return null (stolen port).
 */
export function matchRegistryProcess(ctx: PortMatchContext): RegistryEntry | null {
    const entry = registryEntryForPort(ctx.port);
    if (!entry) {
        return null;
    }

    if (!entry.matchProcess(ctx)) {
        return null;
    }

    return entry;
}

/** Human name when the live process matches a registry entry. */
export function registryNameForProcess(ctx: PortMatchContext): string | null {
    return matchRegistryProcess(ctx)?.name ?? null;
}

/** Human name for a registered port regardless of process match (hint only). */
export function registryNameForPort(port: number): string | null {
    return registryEntryForPort(port)?.name ?? null;
}

export function dashboardUrl(key: DashboardKey, host = "localhost"): string {
    const normalizedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

    return `http://${normalizedHost}:${DASHBOARDS[key].port}`;
}

/**
 * Groups of registry entries sharing a port. Empty array = no conflicts.
 * Covers DASHBOARDS + WEB_SERVICES.
 */
export function findPortConflicts(): ReadonlyArray<{ port: number; keys: string[] }> {
    const byPort = new Map<number, string[]>();

    for (const entry of listPortRegistry()) {
        const keys = byPort.get(entry.port) ?? [];
        keys.push(entry.key);
        byPort.set(entry.port, keys);
    }

    const conflicts: Array<{ port: number; keys: string[] }> = [];
    for (const [port, keys] of byPort) {
        if (keys.length > 1) {
            conflicts.push({ port, keys });
        }
    }

    return conflicts;
}

/** The port a dashboard binds: a valid override, else the registry's. `Number`, not `parseInt`: "3075junk" is no port. */
export function resolveDashboardPort(configured: string | undefined, fallback: number): number {
    const port = Number(configured ?? "");
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}
