import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { genesisToolsMcpRegistration, installGenesisToolsMcp } from "@app/genesis-tools-mcp/lib/mcp-install";
import {
    type AppStatus,
    appBuildSdkProblem,
    appRebuildCommand,
    appStatus,
    buildApp,
} from "@app/macos/lib/permissions/app";
import { createBuildProgressDisplay } from "@app/macos/lib/permissions/swift-progress";
import { discoverTools } from "@app/tools/lib/discovery";
import { whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { findClaudeExecutable } from "@genesiscz/utils/claude";
import { execTool, execToolInteractive, isInteractive, isVerbose, runTool, suggestCommand } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { env } from "@genesiscz/utils/env";
import { checkAppInstalled, describeNeedFailure, type NeedEnv } from "@genesiscz/utils/genesis-tools/capability/needs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { resolveAppBuildSdk } from "@genesiscz/utils/macos/xcode";
import * as p from "@genesiscz/utils/prompts/p";
import pc from "picocolors";
import type { UpdateMode, UpdateOptions } from "./channel";
import { createUpdateProgram, postPullInvocation, switchChannel } from "./channel";
import { printUpdateCatalogue } from "./diff";
import { genesisAppRefreshAction } from "./genesis-app-refresh";
import {
    blockingMarketplaceAliases,
    type InstalledPlugin,
    MARKETPLACE_FALLBACK_SOURCE,
    MARKETPLACE_NAME,
    type MarketplaceEntry,
    type MarketplaceLookup,
    marketplacePointsAtCheckout,
    PLUGIN_REF,
    planMarketplaceAction,
    planPluginAction,
    pluginStepDecision,
} from "./marketplace";
import { offerMcpRegistration } from "./mcp-registration-offer";
import { recoverFromFailedPull } from "./recovery";

/** The `claude` binary the plugin steps run, resolved once before they start (`findClaudeExecutable`). */
let claudeBin = "claude";

/** Bun.spawn throws SYNCHRONOUSLY when the executable is missing, so a bare await never sees it. */
async function runClaude(args: string[]): Promise<number> {
    const started = performance.now();
    let exitCode = 127;

    try {
        exitCode = await Bun.spawn([claudeBin, ...args], { stdio: ["inherit", "inherit", "inherit"] }).exited;
        return exitCode;
    } catch (err) {
        logger.warn({ err, args }, "update: could not run the claude CLI");
        return exitCode;
    } finally {
        logClaudeStep(args, exitCode, started);
    }
}

/** Every claude step's wall time goes to the day log, so a slow update names the step that held it. */
function logClaudeStep(args: string[], exitCode: number, started: number): void {
    logger.debug({ args, exitCode, ms: Math.round(performance.now() - started) }, "update: claude step finished");
}

/** Run a `claude … --json` query and parse it; null on spawn failure, non-zero exit or bad output. */
async function claudeJson<T>(args: string[]): Promise<T | null> {
    let stdout: string;
    let exitCode = 127;
    const started = performance.now();

    try {
        const proc = Bun.spawn([claudeBin, ...args], { stdio: ["ignore", "pipe", "ignore"] });
        stdout = await new Response(proc.stdout).text();
        exitCode = await proc.exited;
    } catch (err) {
        logger.warn({ err, args }, "update: could not run the claude CLI");
        return null;
    } finally {
        logClaudeStep(args, exitCode, started);
    }

    if (exitCode !== 0) {
        logger.debug({ args, exitCode }, "update: claude CLI --json query exited non-zero");
        return null;
    }

    try {
        // Subprocess output is a machine boundary, not a hand-written config: no comment tolerance.
        return SafeJSON.parse(stdout, { strict: true }) as T;
    } catch (err) {
        logger.debug({ err, args }, "update: could not parse claude CLI --json output");
        return null;
    }
}

/** Distinguishes an absent marketplace from a failed listing, which must not trigger a blind replacement. */
async function lookupMarketplace(name: string): Promise<MarketplaceLookup> {
    const entries = await claudeJson<MarketplaceEntry[]>(["plugin", "marketplace", "list", "--json"]);

    if (!Array.isArray(entries)) {
        return { status: "unknown" };
    }

    const entry = entries.find((candidate) => candidate.name === name);

    return entry ? { status: "found", entry, entries } : { status: "absent", entries };
}

/** Requires an exact plugin id; other marketplaces' copies do not satisfy this installation. */
async function installedPlugin(id: string): Promise<InstalledPlugin> {
    const entries = await claudeJson<Array<{ id?: string; version?: string }>>(["plugin", "list", "--json"]);

    if (!Array.isArray(entries)) {
        return { status: "unknown" };
    }

    const entry = entries.find((candidate) => candidate.id === id);
    return entry ? { status: "installed", version: entry.version } : { status: "absent" };
}

/** The version this checkout's plugin manifest declares; undefined when it cannot be read. */
function checkoutPluginVersion(checkout: string): string | undefined {
    const manifest = join(checkout, "plugins", "genesis-tools", ".claude-plugin", "plugin.json");

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(manifest, "utf-8"), { strict: true });

        if (
            typeof parsed === "object" &&
            parsed !== null &&
            "version" in parsed &&
            typeof parsed.version === "string"
        ) {
            return parsed.version;
        }
    } catch (err) {
        logger.debug({ err, manifest }, "update: could not read the checkout's plugin version");
    }

    return undefined;
}

/**
 * Removes the other marketplaces registered for this checkout (see blockingMarketplaceAliases). It uninstalls
 * their plugins, so a terminal is asked first; without one the commands are printed and the step stops.
 */
async function removeMarketplaceAliases(aliases: string[]): Promise<boolean> {
    out.println(
        pc.yellow(
            `\n  Marketplace ${aliases.join(", ")} also points at this checkout, so Claude Code ignores \`marketplace add\` and ${MARKETPLACE_NAME} stays on its old source.`
        )
    );
    const commands = aliases.map((alias) => `claude plugin marketplace remove ${alias}`);

    if (!isInteractive()) {
        out.println(pc.dim(`  Remove it, then run ${toolCommand("update")} again:\n    ${commands.join("\n    ")}`));
        return false;
    }

    const remove = await p.confirm({
        message: `Remove ${aliases.join(", ")} (its plugins are uninstalled; ${PLUGIN_REF} from this checkout replaces them)?`,
        initialValue: true,
        cancel: "back",
    });

    if (p.isCancel(remove) || !remove) {
        out.println(pc.dim(`  Leaving the plugin untouched. Later:\n    ${commands.join("\n    ")}`));
        return false;
    }

    for (const alias of aliases) {
        if ((await runClaude(["plugin", "marketplace", "remove", alias])) !== 0) {
            out.error(pc.red(`  Could not remove marketplace ${alias}; leaving the plugin untouched.`));
            return false;
        }
    }

    return true;
}

const program = createUpdateProgram(runUpdate);

/** Owns channel switching and dependency installation, then hands off to compatible pulled code. */
async function runUpdate(mode: UpdateMode, opts: UpdateOptions): Promise<void> {
    const genesisPath = env.tools.getPath() || resolve(import.meta.dir, "../..");

    if (env.tools.isUpdatePostPull()) {
        await updateAfterPull(genesisPath, opts);
        return;
    }

    out.println(pc.cyan(`\n  Updating GenesisTools${mode === "dev" ? " (dev channel)" : ""}...\n`));

    // 1. Git pull (discard bun.lock changes — it will be regenerated by bun install)
    await Bun.spawn(["git", "checkout", "--", "bun.lock"], {
        cwd: genesisPath,
        stdio: ["inherit", "inherit", "inherit"],
    }).exited;

    const channel = await switchChannel(genesisPath, mode);

    if (channel === "failed") {
        process.exit(1);
    }

    if (channel === "pull") {
        out.println(pc.dim("  Pulling latest changes..."));
        const pull = Bun.spawn(["git", "pull"], {
            cwd: genesisPath,
            stdio: ["inherit", "inherit", "inherit"],
        });
        if ((await pull.exited) !== 0) {
            out.println(pc.yellow("\n  git pull failed — trying to recover without losing local work..."));

            if (!(await recoverFromFailedPull(genesisPath))) {
                out.error(pc.red("\n  Could not update automatically."));
                out.println(pc.dim("  Recover by hand (this discards local changes, so stash first):"));
                out.println(pc.dim(`    cd ${genesisPath}`));
                out.println(pc.dim("    git stash push --include-untracked -m 'pre-update'"));
                out.println(pc.dim("    git fetch origin && git reset --hard origin/master"));
                out.println(pc.dim("  If that still fails, re-clone the repository."));
                process.exit(1);
            }
        }
    }

    // 2. Install dependencies (clean retry if first attempt fails)
    out.println(pc.dim("\n  Installing dependencies..."));
    const install = Bun.spawn(["bun", "install"], {
        cwd: genesisPath,
        stdio: ["inherit", "inherit", "inherit"],
    });

    if ((await install.exited) !== 0) {
        out.println(pc.yellow("  Install failed, retrying with clean node_modules..."));
        rmSync(join(genesisPath, "node_modules"), { recursive: true, force: true });
        const retry = Bun.spawn(["bun", "install"], {
            cwd: genesisPath,
            stdio: ["inherit", "inherit", "inherit"],
        });

        if ((await retry.exited) !== 0) {
            out.error(pc.red("  Failed to install dependencies"));
            process.exit(1);
        }
    }

    // The steps below live in the code that was just pulled, but this process still runs the code it
    // loaded before the pull. Run them in a child instead, or every fix to them reached a user one
    // update late (arwen, 2026-10-25: an update hung on a prompt that the pulled code no longer had).
    const handover = postPullInvocation({
        ...opts,
        source: readFileSync(join(genesisPath, "src/update/index.ts"), "utf-8"),
    });

    if (!handover) {
        out.println(pc.yellow("  This version predates the update handoff; finishing with the current updater."));
        await updateAfterPull(genesisPath, opts);
        return;
    }

    const after = await execToolInteractive(handover.args, { cwd: genesisPath, env: handover.env });
    process.exit(after.exitCode);
}

/** Finishes optional integrations and the catalogue after the source and dependencies are ready. */
async function updateAfterPull(genesisPath: string, opts: UpdateOptions): Promise<void> {
    const srcDir = join(genesisPath, "src");

    // 3. Install or rebuild GenesisTools.app.
    //
    // The bundle lives outside the repo (~/Applications), so a pull never touches it and the
    // existing user would never get the app at all, and after a source change the old launcher
    // would keep running while the repo moved on. Grants survive either way, because re-signing
    // keeps the identity. Rebuilding while this very process runs under the old bundle is safe:
    // the running binary stays mapped until it exits.
    await refreshGenesisApp();

    // 3b. Long-running servers (daemons, gateways, dashboards) keep the code they started with.
    await offerServiceRestarts();

    // 4. Claude Code plugin management. Without a claude binary there is nothing to run: asking first and then
    // failing every step with a stack trace is what a Mac without Claude Code on PATH used to get.
    const inClaudeCode = whoIsCallingHere().isInAgent;
    const resolvedClaude = await findClaudeExecutable();
    logger.debug({ claude: resolvedClaude }, "update: claude CLI for the plugin steps");

    if (resolvedClaude) {
        claudeBin = resolvedClaude;
    } else {
        out.println(
            pc.yellow(
                `  Claude Code CLI not found; skipping the plugin steps. Install Claude Code, then run: ${toolCommand("update")}`
            )
        );
    }

    const pluginStep = pluginStepDecision({
        hasClaude: resolvedClaude !== null,
        plugins: opts.plugins,
        interactive: isInteractive(),
    });
    logger.debug({ pluginStep }, "update: Claude plugin step");

    if (pluginStep === "run") {
        out.println(pc.dim(`\n  No terminal to ask, so the Claude plugin step runs (skip it with --no-plugins).`));
    }

    const runClaudeUpdates =
        pluginStep === "run" ||
        (pluginStep === "ask" &&
            (await p.confirm({
                message: inClaudeCode
                    ? "Run Claude plugin update and marketplace update?"
                    : "Run Claude marketplace update, add, and plugin install?",
                initialValue: true,
            })));
    if (p.isCancel(runClaudeUpdates)) {
        p.cancel("Cancelled");
        process.exit(0);
    }
    if (runClaudeUpdates) {
        // This checkout IS the marketplace — step 1 just pulled it. Registering the GitHub
        // URL instead makes Claude Code clone a SECOND copy into
        // ~/.claude/plugins/marketplaces/genesis-tools and read the plugin from there, so
        // edits in this repo stop taking effect until they are committed AND pushed.
        const checkout = resolve(genesisPath);
        const isCheckout = existsSync(join(checkout, ".claude-plugin", "marketplace.json"));
        const lookup: MarketplaceLookup = await lookupMarketplace(MARKETPLACE_NAME);
        const plan = planMarketplaceAction({ isCheckout, checkout, lookup, resolvePath: resolve });

        if (plan.reason) {
            out.println(pc.yellow(`\n  ${plan.reason}`));
        }

        // Every step below is a prerequisite of the next one. A failure that is only printed
        // and then stepped over is how `tools update` used to uninstall a working plugin and
        // then fail to reinstall it, leaving the user with nothing.
        let marketplaceReady = true;
        let repointed = plan.repointed;

        if (plan.action === "add-checkout") {
            const aliases =
                lookup.status === "unknown"
                    ? []
                    : blockingMarketplaceAliases({
                          entries: lookup.entries ?? [],
                          name: MARKETPLACE_NAME,
                          checkout,
                          resolvePath: resolve,
                      });

            if (aliases.length > 0) {
                marketplaceReady = await removeMarketplaceAliases(aliases);
            }

            if (marketplaceReady) {
                // `marketplace add` OVERWRITES an existing registration's source rather than
                // refusing, so this one command covers both first registration and the flip.
                out.println(
                    pc.dim(
                        plan.repointed ? `\n  Re-pointing marketplace at ${checkout}...` : "\n  Adding marketplace..."
                    )
                );
                marketplaceReady = (await runClaude(["plugin", "marketplace", "add", checkout])) === 0;
            }

            if (marketplaceReady) {
                // An exit 0 is not proof: Claude Code 2.1.305 exits 0 and keeps the old source when another
                // marketplace already holds this folder. Reinstalling then repeated on every update.
                const after = await lookupMarketplace(MARKETPLACE_NAME);
                marketplaceReady =
                    after.status === "found" &&
                    marketplacePointsAtCheckout({ entry: after.entry, checkout, resolvePath: resolve });
                logger.info({ after }, "update: marketplace registration after add");

                if (!marketplaceReady) {
                    out.error(
                        pc.red(
                            `  ${MARKETPLACE_NAME} still does not point at ${checkout}; leaving the installed plugin untouched.`
                        )
                    );
                }
            }
        } else if (plan.action === "add-fallback") {
            out.println(pc.yellow(`\n  ${checkout} is not a GenesisTools checkout; using the GitHub marketplace.`));
            marketplaceReady = (await runClaude(["plugin", "marketplace", "add", MARKETPLACE_FALLBACK_SOURCE])) === 0;
            repointed = false;
        }

        if (!marketplaceReady) {
            out.error(pc.red("  Marketplace registration failed — leaving the installed plugin untouched."));
        } else {
            const checkoutVersion = isCheckout ? checkoutPluginVersion(checkout) : undefined;
            const installed = await installedPlugin(PLUGIN_REF);
            const action = planPluginAction({
                installed,
                checkoutVersion,
                repointed,
                force: opts.forcePlugins === true,
            });
            logger.info({ installed, checkoutVersion, repointed, action }, "update: Claude plugin action");

            if (action === "skip") {
                out.println(
                    pc.dim(
                        `\n  Claude Code plugin is at ${checkoutVersion} from this checkout; nothing to refresh (force with --force-plugins).`
                    )
                );
            } else {
                // Claude Code caches each marketplace's PARSED plugin catalog; even a directory
                // source is not re-read on its own. Skipping this is what makes the next step fail
                // with `Plugin "genesis-tools" not found in marketplace "genesis-tools"`.
                out.println(pc.dim("\n  Refreshing marketplace..."));

                if ((await runClaude(["plugin", "marketplace", "update", MARKETPLACE_NAME])) !== 0) {
                    out.error(pc.red("  Marketplace refresh failed — leaving the installed plugin untouched."));
                } else if (action === "install") {
                    out.println(pc.dim("\n  Installing plugin..."));

                    if ((await runClaude(["plugin", "install", PLUGIN_REF])) !== 0) {
                        out.println(pc.yellow("  Plugin install had issues"));
                    }
                } else if (action === "reinstall") {
                    // The installed copy was taken from the OLD source, and the plugin cache is keyed
                    // by version — so `plugin update` is a no-op whenever the version is unchanged and
                    // the stale copy would survive the flip. Reinstall to re-copy from this checkout.
                    out.println(pc.dim("\n  Reinstalling plugin from this checkout..."));

                    if ((await runClaude(["plugin", "uninstall", PLUGIN_REF, "--keep-data", "-y"])) !== 0) {
                        out.println(pc.yellow("  Plugin uninstall failed — keeping the currently installed copy."));
                    } else if ((await runClaude(["plugin", "install", PLUGIN_REF])) !== 0) {
                        out.error(
                            pc.red(
                                `  Plugin reinstall failed after uninstall. Restore it with: ` +
                                    `claude plugin install ${PLUGIN_REF}`
                            )
                        );
                    }
                } else {
                    out.println(pc.dim("\n  Updating Claude Code plugin..."));

                    if ((await runClaude(["plugin", "update", PLUGIN_REF])) !== 0) {
                        out.println(pc.yellow("  Plugin update had issues"));
                    }
                }
            }
        }

        if (inClaudeCode) {
            out.println(pc.dim("\n  Restart Claude Code to apply the new plugin version."));
        }
    }

    // 4b. The genesis-tools MCP server (D4, round 2): registration stays manual, but a TTY
    // gets asked once it notices the server is missing.
    await offerGenesisToolsMcpRegistration();

    // 5. Show latest changelog entry (full text only with --verbose; the version line in
    // the short summary below already says when it moved).
    const changelogPath = join(genesisPath, "CHANGELOG.md");
    let latestVersionHeading: string | null = null;
    if (existsSync(changelogPath)) {
        const changelog = readFileSync(changelogPath, "utf-8");
        const latestEntry = extractLatestEntry(changelog);
        if (latestEntry) {
            latestVersionHeading =
                latestEntry
                    .split("\n")[0]
                    ?.replace(/^##\s*/, "")
                    .trim() ?? null;

            if (isVerbose()) {
                out.println(pc.cyan("\n  Latest changes:"));
                out.println(pc.dim(`  ${latestEntry.split("\n").join("\n  ")}`));
            }
        }
    }

    // 6. Catalogue summary: only what changed since the last run (D4, round 2 — the full
    // dump every run was unreadable noise). `--verbose` prints the full lists instead.
    const tools = discoverTools(srcDir);
    const skills = discoverSkills(join(genesisPath, "plugins/genesis-tools/skills"));

    out.println(pc.green("\n  GenesisTools updated successfully!\n"));

    printUpdateCatalogue({
        current: {
            version: latestVersionHeading,
            tools: tools.map((t) => ({ name: t.name, description: t.description })),
            skills: skills.map((s) => ({ name: s.name, description: s.description })),
        },
        verbose: isVerbose(),
        println: (line) => out.println(line),
    });

    out.println("");
}

/**
 * Install GenesisTools.app when it is missing, or re-sign it when its sources moved.
 *
 * Never fatal: an update that cannot build the app is still a successful update, tools keep
 * running under the terminal's own permissions, and `tools macos permissions` reports the gap.
 */
/**
 * Offers to restart the servers still on the code from before this update. Both steps run
 * `tools services` as a child, so the freshly pulled code does the work, not the copy this update
 * process loaded before the pull. Agent sessions are never listed there.
 */
async function offerServiceRestarts(): Promise<void> {
    const listed = await execTool(["services", "list", "--json"]);

    if (listed.exitCode !== 0) {
        logger.warn({ stderr: listed.stderr }, "update: could not list services");
        return;
    }

    let stale = 0;

    try {
        const rows: unknown = SafeJSON.parse(listed.stdout, { strict: true });
        stale = Array.isArray(rows)
            ? rows.filter((row) => Array.isArray(row?.stale) && row.stale.length > 0).length
            : 0;
    } catch (error) {
        logger.warn({ error }, `update: ${toolCommand("services")} printed no JSON`);
        return;
    }

    if (stale === 0) {
        return;
    }

    const command = suggestCommand("tools services", { replaceCommand: ["restart", "--stale"] });

    if (!isInteractive()) {
        out.println(pc.yellow(`\n  ${stale} service(s) run code from before this update: ${command}`));
        return;
    }

    out.println(pc.dim(`\n  ${stale} service(s) run code from before this update.`));
    // A restart interrupts whoever uses the server, so it is asked for, default no. `restart --stale`
    // itself picks the stale rows without a prompt, so this confirm is the only one.
    const restart = await p.confirm({
        message: `Restart the ${stale} stale service(s) now?`,
        initialValue: false,
        cancel: "back",
    });

    if (p.isCancel(restart) || !restart) {
        out.println(pc.dim(`  Later: ${command}`));
        return;
    }

    await execToolInteractive(["services", "restart", "--stale"]);
}

/**
 * Keeps an already-installed GenesisTools.app current. #445 made the FIRST build opt-in
 * (`install.sh` asks, this command never did): someone who answered "no", or who runs an
 * old `install.sh` that predates the app, must not have it installed behind their back by a
 * routine update.
 */
export async function refreshGenesisApp({
    needEnv,
    readStatus = appStatus,
    resolveSdk = resolveAppBuildSdk,
    build = buildApp,
}: {
    needEnv?: NeedEnv;
    readStatus?: () => Pick<AppStatus, "built" | "stale">;
    resolveSdk?: typeof resolveAppBuildSdk;
    build?: typeof buildApp;
} = {}): Promise<void> {
    if ((needEnv?.facts.platform() ?? process.platform) !== "darwin") {
        return;
    }

    const status = readStatus();

    if (genesisAppRefreshAction(status) === "skip") {
        return;
    }

    // buildApp() refuses this too, but only after the "Rebuilding" line: say it once and move on. The Command Line
    // Tools build too when one of their SDKs needs no SwiftUI macro plugin (#564).
    const sdk = resolveSdk();
    const sdkProblem = appBuildSdkProblem(sdk);

    if (sdkProblem) {
        logger.info({ sdk }, "update: GenesisTools.app rebuild skipped, no usable SDK");
        out.println(pc.yellow("\n  Skipped rebuilding GenesisTools.app: no installed SDK can build it without Xcode."));
        out.println(pc.dim(`  ${sdkProblem}`));
        return;
    }

    out.println(pc.dim("\n  Rebuilding GenesisTools.app (its sources changed in this update)..."));

    try {
        const progress = createBuildProgressDisplay({
            step: (message) => out.println(pc.dim(`    ${message}`)),
            spinner: () => out.spinner(),
        });
        const result = await build({ onStep: progress.onStep, onProgress: progress.onProgress }).finally(
            progress.finish
        );

        out.println(
            pc.green(
                `  GenesisTools.app rebuilt${result.signature.adhoc ? " (ad-hoc signed — macOS will forget its privacy grants)" : "; privacy grants survive, the signing identity is unchanged"}.`
            )
        );
    } catch (err) {
        logger.warn({ err }, "update: GenesisTools.app rebuild failed");
        out.println(
            pc.yellow(`  Could not rebuild GenesisTools.app: ${err instanceof Error ? err.message : String(err)}`)
        );
        const installed = checkAppInstalled(needEnv);
        const advice = installed.ok
            ? `Tools keep running under the previous bundle. Run \`${appRebuildCommand(needEnv?.builder)}\`.`
            : describeNeedFailure(installed);
        out.println(pc.dim(`  ${advice}`));
    }
}

/**
 * D4, round 2: registration stays manual (never automatic), but `tools update` is where we ask.
 * `genesisToolsMcpRegistration` is read-only; the confirm below is the only place that mutates.
 */
async function offerGenesisToolsMcpRegistration(): Promise<void> {
    await offerMcpRegistration({
        registration: genesisToolsMcpRegistration,
        isTty: isInteractive,
        confirmRegister: async () => {
            const answer = await p.confirm({
                message: "Register the genesis-tools MCP server with Claude Code now?",
                initialValue: false,
                cancel: "back",
            });
            return answer === true;
        },
        register: () => installGenesisToolsMcp(),
        log: (message) => out.println(pc.dim(`\n  ${message}`)),
    });
}

/** Takes the first version heading and its body, excluding the following version's entry. */
function extractLatestEntry(changelog: string): string | null {
    const lines = changelog.split("\n");
    let start = -1;
    let end = lines.length;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith("## ") && start === -1) {
            start = i;
        } else if (lines[i].startsWith("## ") && start !== -1) {
            end = i;
            break;
        }
    }
    if (start === -1) {
        return null;
    }
    return lines.slice(start, end).join("\n").trim();
}

/** Only folders containing SKILL.md enter the catalogue; a missing description falls back to the folder name. */
function discoverSkills(skillsDir: string): Array<{ name: string; description: string }> {
    if (!existsSync(skillsDir)) {
        return [];
    }
    const skills: Array<{ name: string; description: string }> = [];
    for (const entry of readdirSync(skillsDir)) {
        const skillFile = join(skillsDir, entry, "SKILL.md");
        if (existsSync(skillFile)) {
            const content = readFileSync(skillFile, "utf-8");
            const descMatch = content.match(/^description:\s*(.+)$/m);
            skills.push({
                name: entry,
                description: descMatch?.[1]?.trim() ?? entry,
            });
        }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
}

if (import.meta.main) {
    await runTool(program, { tool: "update" });
}
