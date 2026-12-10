import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import type { NitroConfig } from "nitro/types";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";
import viteTsConfigPaths from "vite-tsconfig-paths";
// Relative import on purpose: vite's config bundler inlines relative imports but
// externalizes bare ones, and "@genesiscz/utils/env" is not a resolvable package from
// this isolated workspace — the bare import kept the dev server from booting.
import { env } from "../../../utils/env.client";

// vite's own `UserConfig` has no `test` key. The obvious fix — importing `defineConfig` from
// `vitest/config` — is worse: vitest@3 bundles vite@7 types while this app is on vite@8, so the
// `plugins` array's `Plugin` type collides (tsconfig.build.json used to exclude this file from the
// build gate for that reason; it is included again now). A structural type for exactly the fields
// set below avoids both problems: no import from vitest, so no risk of pulling its nested vite@7 copy.
declare module "vite" {
    interface UserConfig {
        test?: {
            include?: string[];
            exclude?: string[];
            fileParallelism?: boolean;
        };
    }
}

const nitroConfig: NitroConfig = {
    experimental: {
        websocket: false,
    },
    // Quieter in prod (warn+), verbose in dev. Server-side console.* lines are
    // subsystem-prefixed ([db]/[ai]/[bookmarks]/[events]) for greppable triage.
    logLevel: env.node.isProduction() ? 3 : 0,
    // Scan server/routes directory for API and WebSocket handlers
    scanDirs: ["./server"],
};

const dashboardDependency = (specifier: string) =>
    fileURLToPath(new URL(`./node_modules/${specifier}`, import.meta.url));

const bindHost = env.dashboard.getBindHost();

const config = defineConfig({
    server: {
        ...(bindHost ? { host: bindHost } : {}),
        hmr: {
            overlay: false,
        },
    },
    plugins: [
        ...(env.dashboard.isDevtoolsEnabled() ? [devtools()] : []),
        // Nitro and TanStack Start build the app SERVER. A vitest run only needs module
        // resolution, and loading them left a Vite server alive after the suite finished, so every
        // run ended on "close timed out after 10000ms" and paid ~10s of dead wall time. The unit
        // suites import libraries, never routes, so dropping the server plugins under vitest costs
        // nothing. `bun run dev` / `build` are unaffected.
        ...(env.node.isVitest() ? [] : [nitro(nitroConfig), tanstackStart()]),
        // this is the plugin that enables path aliases
        viteTsConfigPaths({
            projects: ["./tsconfig.json"],
        }),
        tailwindcss(),
        viteReact(),
        // @vitejs/plugin-react@6 dropped the inline `babel` option; React Compiler
        // is now wired via the exported reactCompilerPreset + @rolldown/plugin-babel
        // (vite 8 migration). Behaviour is unchanged — every component still gets
        // babel-plugin-react-compiler.
        babel({ presets: [reactCompilerPreset()] }),
    ],
    resolve: {
        dedupe: [
            "react",
            "react-dom",
            "@tanstack/react-query",
            "@tanstack/query-core",
            "@tanstack/react-router",
            "@tanstack/react-start",
            "@tanstack/router-core",
        ],
        alias: [
            { find: "@ui", replacement: fileURLToPath(new URL("../../../utils/ui", import.meta.url)) },
            {
                find: "@dashboard/shared",
                replacement: fileURLToPath(new URL("../../packages/shared/src/index.ts", import.meta.url)),
            },
            {
                find: "@genesiscz/utils/logger/client",
                replacement: fileURLToPath(new URL("../../../utils/logger/client.ts", import.meta.url)),
            },
            {
                find: "@genesiscz/utils/json",
                replacement: fileURLToPath(new URL("../../../utils/json.ts", import.meta.url)),
            },
            {
                find: "@genesiscz/utils/cli/tool-command",
                replacement: fileURLToPath(new URL("../../../utils/cli/tool-command.ts", import.meta.url)),
            },
            {
                find: "@genesiscz/utils/shell/quote",
                replacement: fileURLToPath(new URL("../../../utils/shell/quote.ts", import.meta.url)),
            },
            {
                find: "@genesiscz/utils/env.client",
                replacement: fileURLToPath(new URL("../../../utils/env.client.ts", import.meta.url)),
            },
            {
                find: /^@genesiscz\/utils\/env\/(.+)$/,
                replacement: `${fileURLToPath(new URL("../../../utils/env", import.meta.url))}/$1`,
            },
            {
                find: /^@genesiscz\/utils\/env$/,
                replacement: fileURLToPath(new URL("../../../utils/env/index.ts", import.meta.url)),
            },
            { find: "@radix-ui/react-avatar", replacement: dashboardDependency("@radix-ui/react-avatar") },
            { find: "@radix-ui/react-dialog", replacement: dashboardDependency("@radix-ui/react-dialog") },
            {
                find: "@radix-ui/react-dropdown-menu",
                replacement: dashboardDependency("@radix-ui/react-dropdown-menu"),
            },
            { find: "@radix-ui/react-separator", replacement: dashboardDependency("@radix-ui/react-separator") },
            { find: "@radix-ui/react-slot", replacement: dashboardDependency("@radix-ui/react-slot") },
            { find: "@radix-ui/react-tooltip", replacement: dashboardDependency("@radix-ui/react-tooltip") },
        ],
    },
    // Per-environment dep optimizer fix for the dev-only duplicate-React bug.
    //
    // Under @tanstack/react-start, the `tanstackStart()` plugin only pre-bundles
    // React into the SSR environment when `optimizeDeps.noDiscovery === false`.
    // In non-standard SSR setups (our nested bun workspace included) that
    // condition isn't met, so the SSR environment *lazily discovers* React and
    // optimizes a SECOND copy — distinct from the client pre-bundle. The
    // browser then loads two `react*?v=<hash>` chunks; TanStack Query's
    // useSyncExternalStore observer subscribes on one React instance while the
    // tree renders on the other, so useQuery-driven routes hang on "Loading…"
    // forever (dev only — prod is a single Rollup graph).
    //
    // Fix (community-confirmed on TanStack/router#7119): explicitly declare
    // React in the SSR environment's optimizeDeps so it shares one pre-bundle
    // with the client. `react/compiler-runtime` is included because
    // babel-plugin-react-compiler injects it into every component — it's the
    // entry point the SSR optimizer was diverging on. `resolve.dedupe` alone
    // does NOT fix this (it only affects client-env resolution).
    // Refs: TanStack/router#7119, vitejs/vite#19323, vite-plugin-react#700.
    environments: {
        ssr: {
            optimizeDeps: {
                include: [
                    "react",
                    "react-dom",
                    "react-dom/server",
                    "react/jsx-runtime",
                    "react/jsx-dev-runtime",
                    "react/compiler-runtime",
                ],
            },
        },
    },
    ssr: {
        // nitro virtual DB modules can't be bundled — keep them external.
        external: ["nitro/database", "#nitro-internal-virtual/database"],
        // Bundle Radix + TanStack through Vite (proper CJS→ESM interop); Radix
        // was crashing SSR with "Cannot read properties of null ('useMemo')".
        noExternal: [/^@radix-ui\//, /^@tanstack\//],
    },
    optimizeDeps: {
        // Client environment: pre-bundle every React entrypoint once so the
        // client optimizer produces a single shared React chunk.
        include: [
            "react",
            "react-dom",
            "react/jsx-runtime",
            "react/jsx-dev-runtime",
            "react/compiler-runtime",
            "react-dom/client",
            "@tanstack/react-query",
            "@tanstack/query-core",
        ],
        exclude: ["nitro", "nitro/database"],
    },
    test: {
        // Vitest and Playwright split by BOTH directory and suffix, because
        // vitest's default include (`**/*.{test,spec}.*`) otherwise collects
        // `tests/e2e/*.spec.ts` — Playwright's own testDir — and every run
        // failed with "Playwright Test did not expect test.describe() to be
        // called here". Unit tests are `src/**/*.test.ts`; Playwright owns
        // `tests/e2e/**/*.spec.ts` (see playwright.config.ts).
        include: ["src/**/*.test.{ts,tsx}"],
        exclude: ["**/node_modules/**", "**/dist/**", "tests/e2e/**"],
        // Three test files import `src/drizzle/index.ts`, which opens the sqlite file and runs the
        // migrations at import. Parallel workers on a fresh database (every CI checkout) raced that
        // migration: "database is locked" or "table already exists" in one run out of three. The
        // suite is ten files in three seconds, so one worker at a time costs nothing.
        fileParallelism: false,
    },
});

export default config;
