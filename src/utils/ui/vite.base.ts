import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, normalizePath, type Plugin, type PluginOption, type Rolldown, type UserConfig } from "vite";
// Relative on purpose: config bundlers inline relative imports but externalize bare ones.
import { startLogCap } from "../DashboardApp/log-cap";
import { env } from "../env.client";
import { pinNodeModules } from "./pin-node-modules";

export interface DashboardViteConfig {
    /** Root directory of the dashboard app */
    root: string;
    /** Dev server port */
    port: number;
    /** Additional Vite plugins to merge with defaults */
    plugins?: PluginOption[];
    /** Additional path aliases (merged with @ui default) */
    aliases?: Record<string, string>;
    /** Additional Vite config overrides (merged shallowly) */
    overrides?: Partial<UserConfig>;
    /** TanStack Start plugin options. Pass `false` to disable for non-Start apps. Default: enabled */
    tanstackStartOptions?: Parameters<typeof tanstackStart>[0] | false;
    /** Options passed to @vitejs/plugin-react (e.g., babel config) */
    reactOptions?: Parameters<typeof viteReact>[0];
    /** Extra sibling directories under @app to watch for SSR hot-reload (e.g. ["azure-devops"]).
     *  The tool's own directory and utils/ are watched automatically. */
    watchDirs?: string[];
    /**
     * Dev-server bind address. Defaults to `true` (every interface), which is what these
     * dashboards have always done. Pass `"127.0.0.1"` for a dashboard that serves personal data
     * and has no authentication, so it is not readable by everything on the network.
     */
    host?: boolean | string;
    /**
     * Directories under `root` whose modules only run on the server: TanStack server functions and
     * API route files. The client dependency scan reads them but does not follow their imports.
     */
    serverOnlyDirs?: string[];
    /**
     * In the production SSR build, load the repository's TypeScript modules outside `root` from their source files
     * at run time (Bun), instead of bundling them. A module that loads a sibling by name (`toolParts`,
     * `requireSibling`, `moduleDir(import.meta)`) finds nothing beside a bundled chunk, so a bundled server
     * answers 500 once it reaches one. Needs Bun to run the built server; the dev server is unchanged.
     */
    ssrRepoModulesFromSource?: boolean;
}

/**
 * Path to the browser-safe polyfill for node:async_hooks.
 *
 * TanStack Start imports AsyncLocalStorage at module level in code paths that
 * run on both server and browser. In the browser Vite replaces node:async_hooks
 * with a stub that throws on use. This polyfill provides a no-op implementation
 * that satisfies the import without crashing. Used via resolve.alias below.
 * The alias also reaches SSR code that Vite inlines (TanStack Start's own
 * packages), so the polyfill hands out the real module on a server runtime.
 */
/**
 * A path with its symlinks resolved, or the path itself when it does not exist. A dashboard in a worktree under
 * `/tmp` (a link to `/private/tmp`) had its root and aliases on the link while Vite resolved every package to the real
 * path, so one module could be served under both spellings and a hot update loaded React a second time ("Invalid hook
 * call"). Every path this config hands Vite goes through here, so each file has one spelling.
 */
function canonicalPath(path: string): string {
    return existsSync(path) ? realpathSync(path) : path;
}

/** This file's folder, `src/utils/ui`, with its symlinks resolved. */
const HERE = canonicalPath(__dirname);

const BROWSER_ASYNC_HOOKS_POLYFILL = resolve(HERE, "browser-async-hooks.ts");

/**
 * Absolute path to the published `@genesiscz/utils` package root (src/utils).
 *
 * This file lives at `src/utils/ui/vite.base.ts`, so the package root is its
 * parent directory — resolved from `__dirname` exactly like the `@ui` alias
 * below (`HERE`). Anchoring on `__dirname` (not the passed
 * `root`, which is the dashboard's UI dir) makes the alias authoritative and
 * correct in both the main repo and any git worktree, so browser resolution of
 * `@genesiscz/utils/*` subpaths never depends on the package's `exports` map
 * being complete.
 */
const UTILS_PACKAGE_ROOT = resolve(HERE, "..");

/**
 * Builds with `NODE_ENV=production` whenever Vite builds in production mode. Vite keeps a `NODE_ENV` the shell
 * already exports, so a shell with `NODE_ENV=development` made `vite build` ship React's development build (jsxDEV
 * and its checks, about three times slower per frame). `vite build --mode development` still builds for development.
 * The config hook runs before Vite reads `NODE_ENV` to decide `isProduction`.
 */
export function productionNodeEnvForBuild(): Plugin {
    return {
        name: "gt-production-node-env-for-build",
        config(_config, { command, mode }) {
            if (command === "build" && mode === "production" && !env.node.isProduction()) {
                process.env.NODE_ENV = "production";
            }
        },
    };
}

/**
 * The `ssrRepoModulesFromSource` option: in the SSR build, a TypeScript module of the repository's `src/` outside the
 * dashboard's `root` stays external, imported by its absolute path, so Bun runs it from source with its own
 * `import.meta`. Every importer reaches the same file, so each module still has one instance. `.tsx` files stay
 * bundled: they can import CSS, which only Vite understands.
 */
export function ssrRepoModulesFromSource({ root, repoSrc }: { root: string; repoSrc: string }): Plugin {
    const rootPrefix = `${normalizePath(root).replace(/\/$/, "")}/`;
    const srcPrefix = `${normalizePath(repoSrc).replace(/\/$/, "")}/`;

    return {
        name: "gt-ssr-repo-modules-from-source",
        // Before Vite's own resolver, which would settle every id first.
        enforce: "pre",
        apply: "build",
        applyToEnvironment: (environment) => environment.name === "ssr",
        async resolveId(source, importer, options) {
            if (!importer || source.startsWith("\0")) {
                return null;
            }

            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });

            if (!resolved || resolved.external || resolved.id.includes("?")) {
                return null;
            }

            const file = normalizePath(resolved.id);
            const isRepoModule = file.startsWith(srcPrefix) && !file.startsWith(rootPrefix);

            if (!isRepoModule || !file.endsWith(".ts") || file.endsWith(".d.ts")) {
                return null;
            }

            return { id: file, external: "absolute" };
        },
    };
}

/**
 * Dependency-scan plugin that stops at server-only code.
 *
 * Vite's client dependency scan reads raw source. It does not run the TanStack Start compiler, which
 * strips server function bodies and server route handlers (and the imports only they use) from the
 * client bundle. Without this boundary the scan follows a server function into the repo's server
 * libraries and hands their packages to the browser optimizer. A package with a native addon
 * (`@napi-rs/keyring`, `sherpa-onnx-node`) then fails the whole optimize run with
 * UNLOADABLE_DEPENDENCY, and the dev server exits.
 *
 * `@tanstack/*` imports pass through, because the client keeps the route and server function stubs.
 */
export function stopDepScanAtServerCode(dirs: string[]): Rolldown.Plugin {
    const prefixes = dirs.map((dir) => `${normalizePath(dir).replace(/\/$/, "")}/`);

    return {
        name: "dep-scan-stop-at-server-code",
        resolveId(source, importer) {
            if (!importer || source.startsWith("@tanstack/")) {
                return null;
            }

            const importerPath = normalizePath(importer.split("?")[0]);
            if (!prefixes.some((prefix) => importerPath.startsWith(prefix))) {
                return null;
            }

            return { id: source, external: true };
        },
    };
}

const COMMENT_JSON_BROWSER = resolve(HERE, "comment-json.browser.ts");

/**
 * Gives the browser bundle a native-JSON stand-in for `comment-json`, which `SafeJSON` imports. The server side keeps
 * the real parser (config files may carry comments); the pages only read JSON a server or the page wrote. A dashboard
 * opts in through its `plugins`.
 */
export function browserStrictJson(): Plugin {
    return {
        name: "browser-strict-json",
        enforce: "pre",
        resolveId(source, _importer, options) {
            return source === "comment-json" && options?.ssr !== true ? COMMENT_JSON_BROWSER : null;
        },
    };
}

/**
 * Vite plugin that watches directories outside root so SSR module cache
 * invalidates when files imported via path aliases (e.g. @app) change.
 */
function watchExternalDirs(dirs: string[]): Plugin {
    return {
        name: "watch-external-dirs",
        configureServer(server) {
            for (const dir of dirs) {
                server.watcher.add(dir);
            }
        },
    };
}

/**
 * Dev-server plugin that keeps a detached dashboard's background log under its size cap (`DashboardApp/log-cap.ts`).
 * Does nothing when the dashboard was not started into a log file (`DASHBOARD_LOG_FILE` unset).
 */
function capDashboardLog(): Plugin {
    return {
        name: "cap-dashboard-log",
        apply: "serve",
        configureServer(server) {
            const logFile = env.dashboard.getLogFile();
            if (!logFile) {
                return;
            }

            const stop = startLogCap(logFile);
            server.httpServer?.once("close", stop);
        },
    };
}

/**
 * Derive which directories outside `root` should be watched for SSR hot-reload.
 *
 * Auto-detects:
 * - The tool's own source directory (e.g. root=src/clarity/ui → watches src/clarity/)
 * - src/utils/ (shared utilities)
 *
 * Plus any explicit `extraDirs` (resolved relative to `appDir`).
 */
function deriveWatchDirs(root: string, appDir: string, extraDirs: string[]): string[] {
    const dirs: string[] = [];

    // If root is nested inside @app, find the tool directory
    // e.g. root=src/clarity/ui/, appDir=src/ → toolDir=src/clarity/
    const rootRelativeToApp = relative(appDir, root);

    if (
        rootRelativeToApp &&
        rootRelativeToApp !== "." &&
        !isAbsolute(rootRelativeToApp) &&
        rootRelativeToApp !== ".." &&
        !rootRelativeToApp.startsWith(`..${sep}`)
    ) {
        const withoutUi = rootRelativeToApp.replace(/[\\/]ui$/, "");
        const withoutAppsWeb = withoutUi.replace(/[\\/]apps[\\/]web$/, "");
        const toolRel =
            withoutAppsWeb !== withoutUi || withoutUi !== rootRelativeToApp
                ? withoutAppsWeb
                : rootRelativeToApp.split(/[\\/]/)[0];

        if (toolRel) {
            const toolDir = resolve(appDir, toolRel);

            if (toolDir !== root && existsSync(toolDir)) {
                dirs.push(toolDir);
            }
        }
    }

    // Always watch shared utils
    const utilsDir = resolve(appDir, "utils");

    if (utilsDir !== root && existsSync(utilsDir)) {
        dirs.push(utilsDir);
    }

    // Explicit extra directories (e.g. "azure-devops" → src/azure-devops/)
    for (const extra of extraDirs) {
        const dir = resolve(appDir, extra);
        const rel = relative(appDir, dir);

        if (
            rel &&
            rel !== "." &&
            !isAbsolute(rel) &&
            rel !== ".." &&
            !rel.startsWith(`..${sep}`) &&
            dir !== root &&
            existsSync(dir)
        ) {
            dirs.push(dir);
        }
    }

    return dirs;
}

/**
 * Find the monorepo git root, not the first `.git` walking up from `start`.
 *
 * Some dashboards (e.g. `src/claude-history-dashboard`) still carry a nested
 * `.git` from their scaffold template. Stopping at the first match parked their
 * Vite cache at `<dashboard>/node_modules/.vite-cache/root`, colliding with
 * other tools and causing 504 Outdated Optimize Dep / duplicate React crashes.
 */
function resolveGitRoot(start: string): string {
    let gitRoot = start;
    let dir = start;

    while (dir !== dirname(dir)) {
        if (existsSync(join(dir, ".git"))) {
            gitRoot = dir;
        }

        dir = dirname(dir);
    }

    return gitRoot;
}

/**
 * Per-dashboard cacheDir under `<repo>/node_modules/.vite-cache/<slug>/`.
 *
 * Default Vite cacheDir is `<root>/node_modules/.vite`, which from
 * `src/<tool>/ui` resolves to the repo-root `node_modules/.vite` for every
 * dashboard — so running ≥2 in parallel makes their optimize-deps versioners
 * race, rewriting the same `?v=<hash>` files and breaking already-open tabs
 * with 504 "Outdated Optimize Dep" + "Failed to fetch dynamically imported
 * module". Isolating per dashboard prevents the collision.
 *
 * **Anchored on `.git`, not the closest `node_modules`.** Some tools (e.g.
 * `src/shops`) have their own nested `package.json` + `node_modules`. If we
 * picked that as the cache home, Vite would resolve `react` from the nested
 * tree while the rest of the deps come from the root — duplicate-React
 * "Invalid hook call". Pinning the cache to the repo root guarantees a single
 * resolution chain.
 */
function resolveDashboardCacheDir(root: string): string {
    const gitRoot = resolveGitRoot(root);
    const relativeRoot = relative(gitRoot, root) || "root";
    const slug = createHash("sha1").update(relativeRoot).digest("hex").slice(0, 12);

    return join(gitRoot, "node_modules", ".vite-cache", slug);
}

export function createDashboardViteConfig({
    root: configuredRoot,
    port,
    plugins: extraPlugins = [],
    aliases = {},
    overrides = {},
    tanstackStartOptions,
    reactOptions,
    watchDirs: extraWatchDirs = [],
    host = true,
    serverOnlyDirs = [],
    ssrRepoModulesFromSource: loadRepoModulesFromSource = false,
}: DashboardViteConfig): UserConfig {
    const root = canonicalPath(configuredRoot);
    const {
        plugins: _ignored,
        resolve: _resolveIgnored,
        optimizeDeps: overrideOptimizeDeps,
        define: overrideDefine,
        ...rest
    } = overrides;
    // The dashboard look for this server (`VITE_GT_UI_THEME`), baked in as a literal so SSR and the
    // browser bundle agree; the browser cannot read process env. See `@ui/theme/dashboard-theme`.
    const uiTheme = env.ui.getTheme();
    const uiThemeLiteral = uiTheme && /^[a-z-]+$/.test(uiTheme) ? `"${uiTheme}"` : "undefined";
    const allAliases: Record<string, string> = {
        "@app": resolve(root, "src"),
        "@genesiscz/utils": UTILS_PACKAGE_ROOT,
        ...Object.fromEntries(Object.entries(aliases).map(([find, path]) => [find, canonicalPath(path)])),
    };
    const appDir = allAliases["@app"];
    const aliasArray = Object.entries(allAliases)
        .sort(([a], [b]) => b.length - a.length)
        .map(([find, replacement]) => ({ find, replacement }));
    const externalWatchDirs = appDir ? deriveWatchDirs(root, appDir, extraWatchDirs) : [];

    const corePlugins: PluginOption[] = [
        productionNodeEnvForBuild(),
        pinNodeModules(root),
        tailwindcss(),
        capDashboardLog(),
    ];

    if (loadRepoModulesFromSource) {
        corePlugins.push(ssrRepoModulesFromSource({ root, repoSrc: resolve(UTILS_PACKAGE_ROOT, "..") }));
    }

    if (externalWatchDirs.length > 0) {
        corePlugins.push(watchExternalDirs(externalWatchDirs));
    }

    if (tanstackStartOptions !== false) {
        corePlugins.push(tanstackStart(tanstackStartOptions ?? {}));
    }

    corePlugins.push(viteReact(reactOptions));

    return defineConfig({
        root,
        cacheDir: resolveDashboardCacheDir(root),
        plugins: [...corePlugins, ...extraPlugins],
        server: {
            port,
            host,
            // Off for every dashboard. Vite 8 turns it on when an AI agent starts the server, and then it prints the
            // browser's console errors in the server output. TanStack devtools (`devtools()`) sends that server output
            // back to the browser console as `[Server] …` errors, so each error came back again with one more prefix:
            // claude-history wrote 19.6 GB of its background log in three hours (2026-11-05). A dashboard that loads
            // the devtools still gets the browser's console lines in its server output, as `[Client] …`.
            forwardConsole: false,
            fs: {
                allow: [root, resolve(HERE, "../../..")],
            },
            watch: {
                ignored: ["**/routeTree.gen.ts"],
            },
        },
        resolve: {
            // TanStack devtools packages each ship their own nested copy of
            // solid-js (1.9.11 hoisted vs 1.9.12 nested). Without dedupe the
            // browser loads both, which Solid detects and reports as
            // "You appear to have multiple instances of Solid". React/react-dom
            // dedup is already handled by `pinNodeModules` above.
            dedupe: ["solid-js"],
            alias: [
                { find: "@ui", replacement: HERE },
                { find: "node:async_hooks", replacement: BROWSER_ASYNC_HOOKS_POLYFILL },
                ...aliasArray,
            ],
        },
        optimizeDeps: {
            ...overrideOptimizeDeps,
            ...(serverOnlyDirs.length > 0
                ? {
                      rolldownOptions: {
                          ...overrideOptimizeDeps?.rolldownOptions,
                          plugins: [
                              stopDepScanAtServerCode(serverOnlyDirs.map((dir) => resolve(root, dir))),
                              overrideOptimizeDeps?.rolldownOptions?.plugins,
                          ],
                      },
                  }
                : {}),
            exclude: [
                "bun",
                "@tanstack/react-start-client",
                "@tanstack/start-client-core",
                // Terminal-only packages pulled in by @tanstack/devtools-vite (chalk).
                // Vite 8's rolldown optimizer resolves supports-color to browser.js,
                // which lacks createSupportsColor — exclude the whole chain.
                "chalk",
                "supports-hyperlinks",
                "supports-color",
                ...(overrideOptimizeDeps?.exclude ?? []),
            ],
            include: [
                "@tanstack/history",
                "@tanstack/router-core",
                "@tanstack/router-core/isServer",
                "@tanstack/router-core/scroll-restoration-script",
                "@tanstack/router-core/ssr/client",
                "seroval",
                ...(overrideOptimizeDeps?.include ?? []),
            ],
        },
        ssr: {
            external: ["node:async_hooks", "bun"],
        },
        ...(tanstackStartOptions !== false
            ? {
                  environments: {
                      ssr: {
                          optimizeDeps: {
                              include: [
                                  "react",
                                  "react-dom",
                                  "react-dom/server",
                                  "react/jsx-runtime",
                                  "react/jsx-dev-runtime",
                              ],
                          },
                      },
                  },
              }
            : {}),
        ...rest,
        define: { __GT_UI_THEME__: uiThemeLiteral, ...overrideDefine },
    }) as UserConfig;
}
