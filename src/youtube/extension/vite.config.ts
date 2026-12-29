import { execSync } from "node:child_process";
import { copyFile, cp, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import { env } from "../../utils/env.client";
// Relative + client-safe env facade so vite's config loader and rollup's dep
// scan both inline these without tsconfig path mapping (env.client pulls in no
// bare @app specifiers; json.ts imports only comment-json).
import { SafeJSON } from "../../utils/json";
import { getWebService } from "../../utils/ui/dashboards";

const root = resolve(import.meta.dirname);
const outDir = env.extension.getOutDir();
const dist = outDir ?? resolve(root, "../../../dist/extension");

function copyExtensionStaticAssets(): Plugin {
    return {
        name: "copy-extension-static-assets",
        async closeBundle() {
            await mkdir(dist, { recursive: true });
            await copyFile(resolve(root, "manifest.json"), resolve(dist, "manifest.json"));
            await mkdir(resolve(dist, "icons"), { recursive: true });

            for (const name of ["icon16.png", "icon48.png", "icon128.png"]) {
                await copyFile(resolve(root, "icons", name), resolve(dist, "icons", name));
            }
        },
    };
}

// When building from a git worktree, Brave typically has the extension loaded
// from the MAIN repo's dist/extension — mirror every (re)build there so both
// checkouts serve the fresh bundle. No-op when already building in the main repo.
function mirrorDistToMainRepo(): Plugin {
    return {
        name: "mirror-dist-to-main-repo",
        async closeBundle() {
            if (outDir) {
                return;
            }

            try {
                const commonDir = execSync("git rev-parse --path-format=absolute --git-common-dir", {
                    cwd: root,
                })
                    .toString()
                    .trim();
                const mainRoot = resolve(commonDir, "..");
                const repoRoot = resolve(root, "../../..");

                if (mainRoot === repoRoot) {
                    return;
                }

                await cp(dist, resolve(mainRoot, "dist/extension"), { recursive: true });
                console.info(`[mirror-dist] synced dist/extension to ${mainRoot}`);
            } catch (err) {
                console.warn("[mirror-dist] skipped:", err);
            }
        },
    };
}

const devReload = env.extension.isDevReload();
/** The dev-reload WebSocket port, from the port registry (`youtube-extension`). */
const devReloadPort = getWebService("youtube-extension").port;

const shared: UserConfig = {
    root,
    plugins: [tailwindcss(), viteReact()],
    define: {
        __EXT_DEV_RELOAD__: SafeJSON.stringify(devReload),
        __EXT_DEV_RELOAD_PORT__: SafeJSON.stringify(devReloadPort),
    },
    resolve: {
        alias: {
            "@app": resolve(root, "../.."),
            "@ext": root,
            "@ui": resolve(root, "../../utils/ui"),
            // Same as dashboard vite.base: make @genesiscz/utils/* subpaths
            // resolve to src/utils without depending on the package exports map
            // (components/* are not listed there; rolldown/vite 8 enforces it).
            "@genesiscz/utils": resolve(root, "../../utils"),
        },
    },
};

// Two-pass build: content-script MUST be a self-contained IIFE because Chrome
// MV3 content scripts don't support ES module imports. Background + popup
// happily use module chunks; keep them together to share code.
const target = env.extension.getBuildTarget() ?? "modules";

const configs: Record<string, UserConfig> = {
    modules: {
        ...shared,
        plugins: [...(shared.plugins ?? []), copyExtensionStaticAssets(), mirrorDistToMainRepo()],
        build: {
            outDir: dist,
            // emptyOutDir:false — the content-script pass writes its own file
            // to the same dir. If modules were to empty it, a runtime-only
            // rebuild (bg/popup change) would delete content-script.js and
            // Brave would refuse to load the extension. Manual `tools
            // youtube extension build` runs both passes so stale files get
            // overwritten there.
            emptyOutDir: false,
            rollupOptions: {
                input: {
                    background: resolve(root, "background.ts"),
                    popup: resolve(root, "popup/popup.html"),
                },
                output: {
                    entryFileNames: "[name].js",
                    chunkFileNames: "chunks/[name]-[hash].js",
                    assetFileNames: "assets/[name]-[hash][extname]",
                },
            },
        },
    },
    "content-script": {
        ...shared,
        plugins: [...(shared.plugins ?? []), mirrorDistToMainRepo()],
        // Vite `lib` mode skips the app-build `process.env.NODE_ENV` replace,
        // so React's internals reference `process.env` at runtime. Content
        // scripts run in a browser context with no `process` → replace here.
        define: {
            "process.env.NODE_ENV": SafeJSON.stringify("production"),
            __EXT_DEV_RELOAD__: SafeJSON.stringify(devReload),
            __EXT_DEV_RELOAD_PORT__: SafeJSON.stringify(devReloadPort),
        },
        // Chrome MV3 content-script loader rejects files containing chars it
        // reads as non-UTF-8 (e.g. U+FFFF from regex ranges, dozens of Latin-1
        // supplement chars in bundled HTML-entity tables): "Could not load
        // file 'content-script.js' for content script. It isn't UTF-8
        // encoded." Force esbuild-minify to escape all non-ASCII into \uXXXX
        // so the bundle is pure ASCII.
        esbuild: {
            charset: "ascii",
        },
        build: {
            outDir: dist,
            emptyOutDir: false,
            minify: "esbuild",
            lib: {
                entry: resolve(root, "content-script.ts"),
                name: "GenesisYtContentScript",
                formats: ["iife"],
                fileName: () => "content-script.js",
            },
            rollupOptions: {
                output: {
                    inlineDynamicImports: true,
                    assetFileNames: "assets/[name]-[hash][extname]",
                },
                plugins: [
                    {
                        name: "ascii-only-postprocess",
                        renderChunk(code) {
                            const escaped = code.replace(
                                /[-￿]/g,
                                (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
                            );
                            return { code: escaped, map: null };
                        },
                    },
                ],
            },
        },
    },
};

const config = configs[target];

if (!config) {
    throw new Error(`Unknown EXT_TARGET=${target}. Use 'modules' or 'content-script'.`);
}

export default defineConfig(config);
