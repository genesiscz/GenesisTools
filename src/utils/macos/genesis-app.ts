import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import { inspectPidFile } from "@genesiscz/utils/process/pidfile";

import { genesisToolsDir, genesisToolsDirIn } from "@genesiscz/utils/storage/root";
/**
 * GenesisTools.app is a tiny signed launcher (src/macos/GenesisTools) that becomes the macOS TCC
 * "responsible process" for everything `tools` runs. Calendar, Reminders, Contacts, Full Disk
 * Access, Accessibility and Automation grants then attach to this one bundle instead of to the
 * terminal or launchd job that started the command.
 *
 * The bundle lives outside the repo in ~/Applications, so every checkout and worktree shares one
 * identity and the Full Disk Access "+" picker lists it under Applications without any path typing.
 * TCC keeps its rows across rebuilds and moves: the signature, not the path, is the key.
 */
export const GENESIS_APP_BUNDLE_ID = "com.genesiscz.genesistools";
export const GENESIS_APP_NAME = "GenesisTools";

/** Genesis Markdown.app: what a `genesis-md://` link opens, found by Launch Services wherever the app sits. */
export const GENESIS_MARKDOWN_BUNDLE_ID = "dev.foltyn.genesis.markdown";

/** Build manifest and prompt stamps; the bundle itself lives in ~/Applications. */
export function genesisAppDir(): string {
    return genesisToolsDir("app");
}

/** A rule of the app's Swift that callers must know about before they rely on it (app.ts `APP_ACCEPTS` says each). */
export type AppCapability = "launcher-config" | "text-looks" | "speak-file";

/**
 * Whether the installed GenesisTools.app accepts `capability`, from the manifest its build wrote beside the bundle
 * (`genesisAppInstallDir()`, which a GENESIS_TOOLS_HOME sandbox does not move, as `appStatus` reads it): `undefined`
 * when no manifest exists (no build is installed), `false` when the build predates the capability or its manifest
 * cannot be read. Any worktree can replace the install with its own build, while `tools` runs the main checkout, so a
 * caller asks before it sends something an older build refuses (2026-11-18 00:24: a worktree build without the
 * `--config=` rule replaced the install, and every `tools` start could only be allowed once).
 */
export function installedAppAccepts(capability: AppCapability): boolean | undefined {
    const manifest = installedManifest();

    if (!manifest) {
        return undefined;
    }

    return Array.isArray(manifest.accepts) && manifest.accepts.includes(capability);
}

/**
 * A mark of the code with which the installed app draws an edit: it changes with an install that can draw in another way.
 * A build of before 2026-12-28 has no such mark, and there the one of its whole source stands in. Null: no app.
 */
export function installedAppDrawing(): string | null {
    const manifest = installedManifest();
    const mark = manifest?.drawingHash ?? manifest?.sourceHash;
    return manifest ? (typeof mark === "string" ? mark : "unknown") : null;
}

/** An installed build whose manifest cannot be read is treated as one that says nothing. Null: nothing is installed. */
function installedManifest(): Record<string, unknown> | null {
    const path = join(genesisAppInstallDir(), "manifest.json");

    if (!existsSync(path)) {
        return null;
    }

    try {
        const manifest: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        return isObject(manifest) ? manifest : {};
    } catch (error) {
        logger.warn({ error, path }, "genesis-app: the installed app's manifest could not be read");
        return {};
    }
}

/** The installed bundle, in the app home (`env.tools.getAppHome()`), never in a GENESIS_TOOLS_HOME sandbox. */
export function genesisAppBundlePath(): string {
    return join(env.tools.getAppHome(), "Applications", `${GENESIS_APP_NAME}.app`);
}

/**
 * Whether the GenesisTools.app bundle is on disk. It says nothing about routing (`installedGenesisAppLauncher` also
 * honours the off switch) or about which parts the build links (the install manifest).
 */
export function isGenesisAppBundleInstalled(bundle: string = genesisAppBundlePath()): boolean {
    return existsSync(bundle);
}

/**
 * The installed bundle's own state (its build manifest, the install marker), beside the bundle in the app home. Under
 * a GENESIS_TOOLS_HOME sandbox it stays the real one, so a sandbox sees the app that is installed.
 */
export function genesisAppInstallDir(): string {
    return genesisToolsDirIn(env.tools.getAppHome(), "app");
}

/** Open the permissions window even when the app's preferred main window is the hub. */
export async function openGenesisAppWindow() {
    // The engine itself uses this module for bundle paths and launcher identity.
    const { gt } = await import("@genesiscz/utils/genesis-tools");
    return gt.windows.open({ window: "--window", args: [], activate: true });
}

export function genesisAppLauncherPath(): string {
    return join(genesisAppBundlePath(), "Contents", "MacOS", GENESIS_APP_NAME);
}

/** Written by the GenesisTools window's "Route tools through this app" switch, or `tools macos permissions disable`. */
export function genesisAppDisabledMarkerPath(): string {
    return join(genesisAppDir(), "disabled");
}

export function isGenesisAppDisabledByMarker(): boolean {
    return existsSync(genesisAppDisabledMarkerPath());
}

/** Whether routing through the app is switched off, by `GENESIS_TOOLS_NO_APP=1` or the disabled marker. */
export function isGenesisAppRoutingOff(): boolean {
    return env.tools.isAppLauncherDisabled() || isGenesisAppDisabledByMarker();
}

export function isRunningUnderGenesisApp(): boolean {
    return env.tools.getAppBundleId() === GENESIS_APP_BUNDLE_ID;
}

/**
 * The installed launcher, or null when there is none to use: not macOS, the app was never built,
 * or routing is switched off by env var or marker.
 *
 * Deliberately blind to whether THIS process already runs under the app. Anything that records the
 * launcher for a *later* execution — a launchd plist, or the check for whether one still needs
 * migrating — must ask this question, because the answer has to be the same whether the writing
 * command happened to be launched through the app or not.
 */
export function installedGenesisAppLauncher(): string | null {
    if (process.platform !== "darwin" || isGenesisAppRoutingOff()) {
        return null;
    }

    const launcher = genesisAppLauncherPath();
    return existsSync(launcher) ? launcher : null;
}

/** A swap takes about a second, so an install marker that is still unreadable after this is debris. */
const UNREADABLE_INSTALL_MARKER_MS = 60_000;

/**
 * Present only while `buildApp` swaps the installed bundle, and it names its owner. Between the two
 * renames the launcher path is missing, so a command started then would run without the app's grants.
 */
export function genesisAppInstallMarkerPath(): string {
    return join(genesisAppInstallDir(), "install.lock");
}

export class GenesisAppUpdatingError extends Error {
    constructor(
        readonly lockPath: string,
        readonly holderPid?: number
    ) {
        super(
            `GenesisTools.app is being replaced right now${holderPid ? ` (by pid ${holderPid})` : ""}. No native command was started. The swap takes about a second; try again.`
        );
        this.name = "GenesisAppUpdatingError";
    }
}

/**
 * Read-only admission check. It refuses only while a live process swaps the bundle: a `swift build`
 * (minutes) no longer blocks native commands, because the installed bundle stays the same until the
 * swap. A marker whose owner is gone is logged and ignored, so a crashed build never blocks every
 * native command until the next build.
 */
export function assertGenesisAppNotUpdating(): void {
    if (process.platform !== "darwin" || isGenesisAppRoutingOff()) {
        return;
    }

    const markerPath = genesisAppInstallMarkerPath();

    if (!existsSync(markerPath)) {
        return;
    }

    const state = inspectPidFile(markerPath);
    const caller = process.argv.slice(1).join(" ");

    if (state.status === "none") {
        const ageMs = markerAgeMs(markerPath);

        if (ageMs === null || ageMs > UNREADABLE_INSTALL_MARKER_MS) {
            logger.warn({ markerPath, ageMs, caller }, "genesis app: unreadable install marker ignored");
            return;
        }

        logger.warn({ markerPath, ageMs, caller }, "genesis app: native command refused, the install marker is new");
        throw new GenesisAppUpdatingError(markerPath);
    }

    if (state.status === "dead" || state.status === "foreign") {
        logger.warn(
            { markerPath, holder: state.record, status: state.status, caller },
            "genesis app: install marker left by a process that is gone; native command allowed"
        );
        return;
    }

    logger.warn(
        { markerPath, holder: state.record, ageMs: Date.now() - state.record.writtenAt, caller },
        "genesis app: native command refused while the bundle is being replaced"
    );
    throw new GenesisAppUpdatingError(markerPath, state.pid);
}

function markerAgeMs(path: string): number | null {
    try {
        return Date.now() - statSync(path).mtimeMs;
    } catch (error) {
        logger.debug({ error, path }, "genesis app: install marker vanished while it was read");
        return null;
    }
}

/**
 * The launcher to prepend to a command this process is about to spawn, or null when there is
 * nothing to add — including the case where this process ALREADY runs under the app, since
 * re-wrapping would add a second pair of launcher stages for no gain.
 */
export function genesisAppLauncher(): string | null {
    const launcher = installedGenesisAppLauncher();

    if (!launcher) {
        return null;
    }

    return isRunningUnderGenesisApp() && runsUnderInstalledBuild(launcher) ? null : launcher;
}

/**
 * Whether the launcher this process tree inherited is still the installed one. A rebuild replaces
 * the binary; a long-lived tree (a Claude session started through `gt-cc`) keeps the old one, and
 * macOS cannot resolve a responsible process whose binary is gone, so it denies every grant
 * (tccd: "proc_pidpath_audittoken() failed", 2026-09-24). Such a tree, and one from a launcher
 * too old to record the inode, re-enters through the current launcher instead.
 */
function runsUnderInstalledBuild(launcher: string): boolean {
    const recorded = env.tools.getAppInode();

    if (!recorded) {
        return false;
    }

    try {
        return String(statSync(launcher).ino) === recorded;
    } catch {
        return false;
    }
}

/**
 * Put the launcher in front of a command so AX/Automation run as GenesisTools.app.
 *
 * Uses the installed launcher rather than `genesisAppLauncher()`. The latter returns null when
 * THIS process already runs under the app, assuming responsibility is inherited. That holds for
 * file and Calendar grants; it does not hold reliably for Accessibility and Automation down a
 * long descendant chain. Always re-entering through the launcher is the wrap every immediate
 * spawn (peekaboo, osascript, ax-tool) and every later launchd execution should use.
 */
export function wrapWithGenesisApp(command: readonly string[]): string[] {
    const launcher = installedGenesisAppLauncher();
    return launcher ? [launcher, ...command] : [...command];
}

function escapeXml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `<array>…</array>` for a launchd ProgramArguments key, already routed through the launcher when available. */
export function launchdProgramArgumentsXml(command: readonly string[], indent = "  "): string {
    const items = wrapWithGenesisApp(command)
        .map((arg) => `${indent}  <string>${escapeXml(arg)}</string>`)
        .join("\n");
    return `${indent}<array>\n${items}\n${indent}</array>`;
}

/**
 * True when a plist written before GenesisTools.app existed (or with the launcher off) still runs
 * the bare command while the launcher is available now. Each service migrates on its next
 * user-triggered start; nothing rewrites a live job behind the user's back.
 */
export function launchdPlistNeedsGenesisApp(plistPath: string): boolean {
    const launcher = installedGenesisAppLauncher();

    if (!launcher || !existsSync(plistPath)) {
        return false;
    }

    try {
        return !readFileSync(plistPath, "utf8").includes(launcher);
    } catch {
        return false;
    }
}

export const LAUNCHD_MIGRATION_HINT =
    "runs outside GenesisTools.app, so it cannot use the shared privacy grants; its next start migrates it";

export interface ResponsibleIdentity {
    kind: "genesis-app" | "host-app" | "unknown";
    /** bundle id of the process macOS holds responsible for this one */
    bundleId?: string;
}

/** Who macOS asks when this process touches Calendar, Reminders, files under TCC, and so on. */
export function responsibleIdentity(): ResponsibleIdentity {
    if (isRunningUnderGenesisApp()) {
        return { kind: "genesis-app", bundleId: GENESIS_APP_BUNDLE_ID };
    }

    const host = env.device.getHostBundleIdentifier();

    if (host) {
        return { kind: "host-app", bundleId: host };
    }

    return { kind: "unknown" };
}

export function describeResponsibleIdentity(): string {
    const identity = responsibleIdentity();

    switch (identity.kind) {
        case "genesis-app":
            return `GenesisTools.app (${identity.bundleId})`;
        case "host-app":
            return `the app "${identity.bundleId}" that launched tools`;
        default:
            return "the process that launched tools (under launchd that is the `bun` binary)";
    }
}
