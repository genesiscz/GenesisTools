import { resolve } from "node:path";
// Relative on purpose: config bundlers inline relative imports but externalize bare ones.
import { env } from "../../utils/env.client";
import { DASHBOARDS, resolveDashboardPort } from "../../utils/ui/dashboards";
import { createDashboardViteConfig } from "../../utils/ui/vite.base";

export default createDashboardViteConfig({
    root: __dirname,
    port: resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port),
    // Loopback only. The dashboard reads and writes the whole work store with no authentication, and a write is
    // recorded as the owner's.
    host: DASHBOARDS.work.bindHost ?? "127.0.0.1",
    aliases: {
        "@app": resolve(__dirname, "../.."),
    },
    // The API route loads the work library (bun:sqlite and the tools it calls). The client dependency scan stops there.
    serverOnlyDirs: ["routes/api"],
    // A production build serves the work library from source: its registries load sibling modules by name.
    ssrRepoModulesFromSource: true,
    tanstackStartOptions: {
        srcDirectory: ".",
    },
});
