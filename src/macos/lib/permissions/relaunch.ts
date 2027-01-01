import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { genesisAppBundlePath, genesisAppDir } from "@genesiscz/utils/macos/genesis-app";
import { type ProcessEntry, readProcessEnvironment } from "@genesiscz/utils/process/processes";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { genesisToolsDir, genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { faceOfFirstArgument, type WindowFaceKind } from "./parts";

/**
 * Faces that survive a rebuild. `reapStaleAppFaces` kills every face of the replaced bundle, and a review or
 * hub window that was open simply vanished; the widget did too, after every install, until 2026-10-11.
 * Before the reap, each long-lived face's exact argv is recorded; after it, exactly those faces start again
 * from the NEW bundle with the same arguments, behind the app in front. An installed recorder starts even if
 * its old face had exited. Short-lived faces (`--rpc`, `--notify`, link routers, scripted runs) end on their own.
 *
 * The argv comes from the record each window face writes at launch (`~/.genesis-tools/app/faces/<pid>.json`,
 * Sources/App/FaceRecord.swift), because `ps` joins argv with spaces and a path with a space in it
 * (`--repo "/x/My Repo"`) would come back as two arguments. A face started by a build that wrote no
 * record falls back to the `ps` line, with the words after a flag joined back into one value.
 */

export type { WindowFaceKind };

/**
 * The variables that decide whose data a face reads and which `tools` it runs: a face started on a sandbox
 * (`GENESIS_TOOLS_HOME=/tmp/x`) or on a worktree's CLI comes back with the values it had, never with the build's.
 */
export const RESTORED_ENVIRONMENT = ["GENESIS_TOOLS_HOME", "GENESIS_TOOLS_BIN", "GENESIS_HUB_SERVER", "HOME"] as const;

export interface WindowFace {
    pid: number;
    kind: WindowFaceKind;
    argv: string[];
    /** True when the argv came from the face's own record, false when it was rebuilt from `ps`. */
    lossless: boolean;
    /**
     * One window of the review process: whether it was that process's front window. All its windows share the
     * process's pid, so only this one may activate. Absent for a face that is one window.
     */
    front?: boolean;
    /** The face's values of {@link RESTORED_ENVIRONMENT}; absent when it had none of them. */
    environment?: Record<string, string>;
}

export interface RelaunchStep {
    /** The previous process, or null for an installed recorder with no previous process. */
    pid: number | null;
    kind: WindowFaceKind;
    argv: string[];
    activate: boolean;
    /** Set on the reopened face with `open --env`; every other restored variable is removed (`openEnvironment`). */
    environment?: Record<string, string>;
}

interface FaceRecord {
    pid: number;
    argv: string[];
    /** The review process's open windows, one launch argv each (Parts/Hub/Review/ReviewWindow.swift). */
    windows?: string[][];
    /** The index in `windows` of the review window that was in front (the key one, else the last ordered in). */
    front?: number;
}

/** Flags that make a face a one-shot scripted run: it ends on its own and must never come back. */
const SCRIPTED_FLAGS = new Set(["--snapshot", "--bench", "--headless"]);
/** With these the recorder draws without a window. For other faces `--sheet` opens one. */
const RECORDER_DRAWS = new Set(["--still", "--sheet", "--export", "--looks"]);

export function facesRecordDir(): string {
    return join(genesisAppDir(), "faces");
}

/**
 * Which window a face's argv opens, or null for every face that must not be relaunched: the faces whose declaration
 * has a `reopen` name (parts.ts). --rpc, --notify, --mic and --capsule end on their own, a link router must never be
 * kept alive, and the link relay comes back through `RelaunchCapture.relay`.
 */
export function windowFaceKind(argv: string[]): WindowFaceKind | null {
    if (argv.some((arg) => SCRIPTED_FLAGS.has(arg))) {
        return null;
    }

    const kind = faceOfFirstArgument(argv[0] ?? "")?.reopen ?? null;
    return kind === "recorder" && argv.some((arg) => RECORDER_DRAWS.has(arg)) ? null : kind;
}

/**
 * Rebuilds an argv from the space-joined `ps` text. Every flag starts a new argument; the words after a
 * flag up to the next flag are one value, so `--repo /x/My Repo --scope branch` keeps its path whole.
 * Lossy only for a value that itself starts with `--` or holds two spaces in a row.
 */
export function argvFromPs(rest: string): string[] {
    const words = rest.split(" ").filter((word) => word !== "");
    const argv: string[] = [];
    let last: "none" | "flag" | "value" = "none";

    for (const word of words) {
        if (word.startsWith("--")) {
            argv.push(word);
            last = "flag";
        } else if (last === "flag") {
            argv.push(word);
            last = "value";
        } else if (last === "value") {
            argv[argv.length - 1] = `${argv[argv.length - 1]} ${word}`;
        } else {
            argv.push(word);
        }
    }

    return argv;
}

/** The pids the reap is about to kill, each with the `ps` text after the launcher path. */
function staleLauncherLines(options: {
    processes: Pick<ProcessEntry, "pid" | "command">[];
    launcherPath: string;
    stalePids: Set<string>;
}): Array<{ pid: number; rest: string }> {
    const { processes, launcherPath, stalePids } = options;
    return processes.flatMap((entry) => {
        if (!stalePids.has(String(entry.pid)) || !entry.command?.startsWith(launcherPath)) {
            return [];
        }
        return [{ pid: entry.pid, rest: entry.command.slice(launcherPath.length).trim() }];
    });
}

/** Whether the reap is about to kill a link relay (`GenesisTools --link-relay`). */
export function linkRelayAmong(options: {
    processes: Pick<ProcessEntry, "pid" | "command">[];
    launcherPath: string;
    stalePids: Set<string>;
}): boolean {
    return staleLauncherLines(options).some((line) => line.rest === "--link-relay");
}

/**
 * The window faces among the pids the reap is about to kill. A record is trusted only while
 * its argv still matches the process entry, so a reused pid never borrows another
 * face's arguments.
 */
export function windowFacesFromPs(options: {
    processes: Pick<ProcessEntry, "pid" | "command">[];
    launcherPath: string;
    stalePids: Set<string>;
    records: Map<number, string[]>;
    windows?: Map<number, string[][]>;
    /** The front window's index in `windows`, by pid (`readFaceFrontWindows`). */
    fronts?: Map<number, number>;
}): WindowFace[] {
    const { records } = options;
    const faces: WindowFace[] = [];

    for (const { pid, rest } of staleLauncherLines(options)) {
        const recorded = records.get(pid);
        const lossless = recorded !== undefined && recorded.join(" ") === rest;
        const argv = lossless ? recorded : argvFromPs(rest);
        const kind = windowFaceKind(argv);
        // One review process holds every review window; its record lists them, and each comes back.
        const windows = lossless && kind === "review" ? (options.windows?.get(pid) ?? []) : [];

        const front = options.fronts?.get(pid);

        if (windows.length > 0) {
            faces.push(
                ...windows.map((window, index) => ({
                    pid,
                    kind: "review" as const,
                    argv: window,
                    lossless,
                    ...(front === undefined ? {} : { front: index === front }),
                }))
            );
        } else if (kind) {
            faces.push({ pid, kind, argv, lossless });
        }
    }

    return faces;
}

/** `lsappinfo info -only pid <front ASN>` prints `"pid"=123`. */
export function parseFrontmostPid(output: string): number | null {
    const match = output.match(/"pid"\s*=\s*(\d+)/);
    return match ? Number(match[1]) : null;
}

/** Flags that run something once at a face's launch: a value after each, none, or an optional one. */
interface OneShotFlags {
    value: Set<string>;
    bare: Set<string>;
    optional: Set<string>;
}

/** Sources/Hub/HubWindow.swift. */
const HUB_ONE_SHOTS: OneShotFlags = {
    value: new Set([
        "--inbox-resume",
        "--inbox-info",
        "--decision",
        "--question",
        "--timeline-open",
        "--timeline-action",
    ]),
    bare: new Set(["--digest", "--rules", "--prompts", "--handoff"]),
    optional: new Set(["--palette", "--find", "--session-search"]),
};

/** Sources/WidgetWindow.swift: open the settings, open a session, or only make sure the widget runs. */
const WIDGET_ONE_SHOTS: OneShotFlags = {
    value: new Set(["--session-key"]),
    bare: new Set(["--settings", "--ensure-running"]),
    optional: new Set(),
};

/** Parts/Features/FeaturesEntry.swift: the settings page to open, and the context it opens with. */
const FEATURES_ONE_SHOTS: OneShotFlags = {
    value: new Set(["--page", "--page-context"]),
    bare: new Set(),
    optional: new Set(),
};

/** Parts/Meetings/Window/MeetingsFace.swift: a routed Moment plays at the launch that carried it, never at a reopen. */
const MEETINGS_ONE_SHOTS: OneShotFlags = {
    value: new Set(["--play-request"]),
    bare: new Set(),
    optional: new Set(),
};

function withoutOneShots(argv: string[], flags: OneShotFlags): string[] {
    const kept: string[] = [];

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        const next = argv[index + 1];
        // `--page=widgets.general`: the one-argument form (Host/FeatureSettingsLaunch.swift writes it).
        const joinedFlag = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : undefined;

        if (joinedFlag !== undefined && (flags.value.has(joinedFlag) || flags.optional.has(joinedFlag))) {
            continue;
        }

        if (flags.value.has(arg)) {
            index++;
            continue;
        }

        if (flags.optional.has(arg)) {
            if (next !== undefined && !next.startsWith("--")) {
                index++;
            }

            continue;
        }

        if (flags.bare.has(arg)) {
            continue;
        }

        kept.push(arg);
    }

    return kept;
}

/** A hub's argv without its one-shot actions, so a rebuild reopens the window and does not run them again. */
export function withoutHubActions(argv: string[]): string[] {
    return withoutOneShots(argv, HUB_ONE_SHOTS);
}

/**
 * What each face starts with again. Only the face that was frontmost activates, and it goes last so it
 * ends in front; every other one opens behind (`open -g` plus the face's own `--no-activate`). A hub
 * also gets `--resume`: it reopens the mode and selection it last showed (Sources/Hub/HubPlace.swift),
 * and an older hub's record that has none keeps its own arguments. The widget and Clicky come back
 * without the settings page or session they were opened with; the widget also gets `--ensure-running`,
 * so a copy that finds one already started (by another face) exits instead of opening the settings, and
 * `--no-activate` keeps a widget that is switched off from opening them on its own. Copies of one window
 * (settings windows opened before that face held an instance lock) come back as one: the frontmost copy
 * when it is among them, else the first.
 */
export function relaunchPlan(
    faces: WindowFace[],
    frontPid: number | null,
    parts: readonly string[] = []
): RelaunchStep[] {
    const steps = faces.map((face): RelaunchStep => {
        // A review process's other windows open behind its front one: they share its pid.
        const activate = face.pid === frontPid && face.front !== false;
        const kept = face.argv.filter((arg) => arg !== "--no-activate" && arg !== "--resume");
        let argv = kept;

        if (face.kind === "settings") {
            argv = ["--window"];
        } else if (face.kind === "hub") {
            argv = [...withoutHubActions(kept), "--resume"];
        } else if (face.kind === "widget") {
            argv = [...withoutOneShots(kept, WIDGET_ONE_SHOTS), "--ensure-running"];
        } else if (face.kind === "features") {
            argv = ["--features", ...withoutOneShots(kept.slice(1), FEATURES_ONE_SHOTS)];
        } else if (face.kind === "meetings") {
            argv = withoutOneShots(kept, MEETINGS_ONE_SHOTS);
        } else if (face.kind === "recorder") {
            // Its menu bar item only: an editor window it had reopens from the menu's recent list.
            argv = ["--recorder"];
        }

        if (!activate) {
            argv.push("--no-activate");
        }

        return {
            pid: face.pid,
            kind: face.kind,
            argv,
            activate,
            ...(face.environment ? { environment: face.environment } : {}),
        };
    });
    const unique = new Map<string, RelaunchStep>();

    for (const step of steps) {
        // The same window on another sandbox is another window.
        const environment = Object.entries(step.environment ?? {}).map(([key, value]) => `${key}=${value}`);
        const key = [...environment, ...step.argv.filter((arg) => arg !== "--no-activate")].join("\0");
        const kept = unique.get(key);

        if (!kept || (step.activate && !kept.activate)) {
            unique.set(key, step);
        }
    }

    const once = [...unique.values()];
    if (parts.includes("recorder") && !once.some((step) => step.kind === "recorder")) {
        once.push({ pid: null, kind: "recorder", argv: ["--recorder", "--no-activate"], activate: false });
    }
    return [...once.filter((step) => !step.activate), ...once.filter((step) => step.activate)];
}

function spawnText(
    cmd: string[],
    environment?: Record<string, string | undefined>
): { code: number; stdout: string; stderr: string } {
    logger.debug({ cmd }, "relaunch: spawn");
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", ...(environment ? { env: environment } : {}) });
    return {
        code: proc.exitCode,
        stdout: new TextDecoder().decode(proc.stdout),
        stderr: new TextDecoder().decode(proc.stderr),
    };
}

function isFaceRecord(value: unknown): value is FaceRecord {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    if (!("pid" in value) || !("argv" in value)) {
        return false;
    }

    const { pid, argv } = value;
    return typeof pid === "number" && isArgv(argv);
}

function isArgv(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((arg: unknown) => typeof arg === "string");
}

/**
 * Every face record on disk, by pid. An unreadable one is skipped and logged, and a folder that cannot be listed
 * gives none: each face then comes back from its `ps` line, and the reap still knows whether a link relay ran.
 */
export function readFaceRecords(dir = facesRecordDir()): Map<number, string[]> {
    return new Map(readFaceFiles(dir).map((record) => [record.pid, record.argv]));
}

/** Which of its recorded windows each review process had in front, by pid; a record from before `front` has none. */
export function readFaceFrontWindows(dir = facesRecordDir()): Map<number, number> {
    const fronts = new Map<number, number>();

    for (const record of readFaceFiles(dir)) {
        if (record.front !== undefined && record.windows && record.front < record.windows.length) {
            fronts.set(record.pid, record.front);
        }
    }

    return fronts;
}

/** The open review windows each review process recorded, by pid. */
export function readFaceWindows(dir = facesRecordDir()): Map<number, string[][]> {
    const windows = new Map<number, string[][]>();

    for (const record of readFaceFiles(dir)) {
        if (record.windows && record.windows.length > 0) {
            windows.set(record.pid, record.windows);
        }
    }

    return windows;
}

function readFaceFiles(dir: string): FaceRecord[] {
    const records: FaceRecord[] = [];

    if (!existsSync(dir)) {
        return records;
    }

    let names: string[];
    try {
        names = readdirSync(dir);
    } catch (err) {
        logger.warn({ err, dir }, "relaunch: face records unreadable; faces come back from their ps lines");
        return records;
    }

    for (const name of names) {
        if (!name.endsWith(".json")) {
            continue;
        }

        try {
            const parsed: unknown = SafeJSON.parse(readFileSync(join(dir, name), "utf8"), { strict: true });

            if (isFaceRecord(parsed)) {
                const raw: unknown[] = "windows" in parsed && Array.isArray(parsed.windows) ? parsed.windows : [];
                const windows = raw.filter(isArgv);
                const at = "front" in parsed && typeof parsed.front === "number" ? parsed.front : -1;
                // The index into the kept windows: an unreadable entry before the front one shifts it.
                const front = isArgv(raw[at]) ? raw.slice(0, at).filter(isArgv).length : undefined;
                records.push({ pid: parsed.pid, argv: parsed.argv, windows, front });
            }
        } catch (err) {
            logger.debug({ err, name }, "relaunch: face record unreadable, skipped");
        }
    }

    return records;
}

/** Drops the records of faces that are gone (a SIGTERM skips the face's own cleanup). */
export function pruneFaceRecords(dir = facesRecordDir()): void {
    if (!existsSync(dir)) {
        return;
    }

    for (const name of readdirSync(dir)) {
        const pid = Number(name.replace(/\.json$/, ""));

        if (!name.endsWith(".json") || !Number.isInteger(pid) || isProcessAlive(pid)) {
            continue;
        }

        rmSync(join(dir, name), { force: true });
    }
}

function frontmostPid(): number | null {
    const front = spawnText(["lsappinfo", "front"]);

    if (front.code !== 0 || front.stdout.trim() === "") {
        logger.debug({ stderr: front.stderr }, "relaunch: no frontmost app");
        return null;
    }

    const info = spawnText(["lsappinfo", "info", "-only", "pid", front.stdout.trim()]);
    return info.code === 0 ? parseFrontmostPid(info.stdout) : null;
}

/** What a rebuild starts again: the faces it stopped, and whether a link relay comes back before them. */
export interface RelaunchCapture {
    steps: RelaunchStep[];
    /** A link relay was among the stopped faces, or a face that comes back needs one in front of it. */
    relay: boolean;
    /**
     * Faces that stay closed because the kernel withheld their environment: reopened with the build's, a face started
     * on a sandbox would come back on the real data. The build output names each one.
     */
    unrestorable: WindowFace[];
    /** Every faces folder the capture read, the sandboxes of the stopped faces among them: the relaunch prunes each. */
    recordDirs: string[];
}

/**
 * A face's values of {@link RESTORED_ENVIRONMENT}, or undefined when it had none of them. A face that ran on its own
 * `GENESIS_TOOLS_HOME` (a sandbox) also keeps its `HOME`: the sandbox's other app data (the Wispr Flow folder) is read
 * through `homedir()`, and a meetings window reopened on the sandbox but the real home mixed the two (2026-11-05).
 * `HOME` is restored independently: a HOME-only sandbox must not inherit the build process's home.
 */
export function restoredEnvironment(environment: Record<string, string>): Record<string, string> | undefined {
    const kept: Record<string, string> = Object.fromEntries(
        RESTORED_ENVIRONMENT.flatMap((key) => (environment[key] ? [[key, environment[key]]] : []))
    );

    return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * The home a face keeps its records in, as `genesisHome()` in Swift: its `GENESIS_TOOLS_HOME`, else its `HOME`.
 */
export function faceHome(environment: Record<string, string>): string {
    return environment.GENESIS_TOOLS_HOME || environment.HOME || homedir();
}

/**
 * The faces among `stalePids` with their argv, in start order. `frontPid` is asked only when a face comes
 * back. A link relay that was not running starts only for the faces that come back (each window face
 * starts one first itself), so a reap of nothing but short-lived faces starts nothing. `environment` reads a
 * stopped process's environment, null when the kernel withholds it; such a face stays closed (`unrestorable`).
 */
export function planRelaunch(options: {
    processes: Pick<ProcessEntry, "pid" | "command">[];
    launcherPath: string;
    stalePids: Set<string>;
    records: Map<number, string[]>;
    windows?: Map<number, string[][]>;
    fronts?: Map<number, number>;
    frontPid: () => number | null;
    environment: (pid: number) => Record<string, string> | null;
    recordDirs?: string[];
    parts?: readonly string[];
}): RelaunchCapture {
    const faces: WindowFace[] = [];
    const unrestorable: WindowFace[] = [];

    for (const face of windowFacesFromPs(options)) {
        const environment = options.environment(face.pid);

        if (environment === null) {
            unrestorable.push(face);
            continue;
        }

        const restored = restoredEnvironment(environment);
        faces.push(restored ? { ...face, environment: restored } : face);
    }

    // Never replace a recorder whose environment we could not read with one on another home.
    const parts = unrestorable.some((face) => face.kind === "recorder") ? [] : options.parts;
    const steps = relaunchPlan(faces, faces.length > 0 ? options.frontPid() : null, parts);
    return {
        steps,
        relay: steps.length > 0 || linkRelayAmong(options),
        unrestorable,
        recordDirs: options.recordDirs ?? [],
    };
}

interface FaceFolder {
    records: Map<number, string[]>;
    windows: Map<number, string[][]>;
    fronts: Map<number, number>;
}

/**
 * Each stopped face's record, window list and front window, read only from the faces folder of its own home
 * (`faceHome`), so a record a sandbox holds for a reused pid never answers for a face of another home. A face whose
 * environment is unreadable reads the build's folder (`defaultDir`): it stays closed, and its argv names it.
 */
export function readStoppedFaceRecords(
    environments: Map<number, Record<string, string> | null>,
    defaultDir = facesRecordDir()
): FaceFolder & { recordDirs: string[] } {
    const folders = new Map<string, FaceFolder>();
    const found: FaceFolder = { records: new Map(), windows: new Map(), fronts: new Map() };

    for (const [pid, environment] of environments) {
        const dir = environment ? genesisToolsDirIn(faceHome(environment), "app", "faces") : defaultDir;
        const folder = folders.get(dir) ?? {
            records: readFaceRecords(dir),
            windows: readFaceWindows(dir),
            fronts: readFaceFrontWindows(dir),
        };
        folders.set(dir, folder);
        const argv = folder.records.get(pid);
        const list = folder.windows.get(pid);
        const front = folder.fronts.get(pid);

        if (argv) {
            found.records.set(pid, argv);
        }

        if (list) {
            found.windows.set(pid, list);
        }

        if (front !== undefined) {
            found.fronts.set(pid, front);
        }
    }

    return { ...found, recordDirs: [...folders.keys()] };
}

/**
 * The faces of `stalePids` with their argv, and which of them is in front. Call before the reap. Each face's record
 * is read from its own home: a face started on a sandbox (`GENESIS_TOOLS_HOME`) wrote it there, not into the build's.
 */
export function captureRelaunch(options: {
    processes: Pick<ProcessEntry, "pid" | "command" | "name" | "zombie">[];
    launcherPath: string;
    stalePids: string[];
    parts?: readonly string[];
}): RelaunchCapture {
    const listing = { ...options, stalePids: new Set(options.stalePids) };
    let capture: RelaunchCapture;

    try {
        const lines = staleLauncherLines(listing);
        const environments = new Map(lines.map(({ pid }) => [pid, readProcessEnvironment(pid)]));
        const { records, windows, fronts, recordDirs } = readStoppedFaceRecords(environments);
        const launcherName = basename(options.launcherPath);
        // A live process whose argv the kernel withheld could be a recorder on another home.
        const unreadableLauncher = options.processes.some(
            ({ command, name, zombie }) => command === null && name === launcherName && !zombie
        );
        capture = planRelaunch({
            ...listing,
            parts: unreadableLauncher ? [] : options.parts,
            records,
            windows,
            fronts,
            frontPid: frontmostPid,
            environment: (pid) => environments.get(pid) ?? null,
            recordDirs,
        });
    } catch (err) {
        // The listing still tells us whether we stopped a relay. A failed capture cannot establish a face's home.
        const relay = linkRelayAmong(listing);
        logger.warn({ err, relay }, "relaunch: faces could not be recorded; they stay closed after the reap");
        return { steps: [], relay, unrestorable: [], recordDirs: [] };
    }

    logger.info(
        {
            faces: capture.steps.map((entry) => ({
                pid: entry.pid,
                kind: entry.kind,
                argv: entry.argv,
                environment: entry.environment,
            })),
            unrestorable: capture.unrestorable.map((face) => ({ pid: face.pid, kind: face.kind, argv: face.argv })),
            relay: capture.relay,
            front: capture.steps.find((entry) => entry.activate)?.pid ?? null,
            recordDirs: capture.recordDirs,
        },
        "relaunch: faces recorded before the reap"
    );
    return capture;
}

/** The windowless face that takes link deliveries, started in the background before any window face. */
export function linkRelayOpenArgs(bundle: string): string[] {
    return ["open", "-n", "-g", bundle, "--args", "--link-relay"];
}

/** `open --env` for each restored variable the face had. */
function environmentArgs(environment: Record<string, string> | undefined): string[] {
    return Object.entries(environment ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
}

/**
 * The environment `open` runs with for a face: the build's, without any {@link RESTORED_ENVIRONMENT} variable. `open`
 * hands its own environment to the app it starts, so a build run on a sandbox would otherwise move every face onto
 * that sandbox; the face's own values come back through `--env`.
 */
export function openEnvironment(
    environment: Record<string, string | undefined> = env.getProcessEnv()
): Record<string, string | undefined> {
    const restored: readonly string[] = RESTORED_ENVIRONMENT;
    return Object.fromEntries(Object.entries(environment).filter(([key]) => !restored.includes(key)));
}

/**
 * The `open` commands a relaunch runs, in order: the link relay first (the oldest instance gets the links,
 * LinkRelay.swift), then one per face, behind the front app (`-g`) unless it was the front face, with the
 * restored variables it had (`--env`). `step` is null for the relay.
 */
export function relaunchCommands(
    capture: RelaunchCapture,
    bundle: string
): Array<{ step: RelaunchStep | null; args: string[] }> {
    const faces = capture.steps.map((entry) => ({
        step: entry,
        args: [
            "open",
            "-n",
            ...(entry.activate ? [] : ["-g"]),
            ...environmentArgs(entry.environment),
            bundle,
            "--args",
            ...entry.argv,
        ],
    }));
    return capture.relay ? [{ step: null, args: linkRelayOpenArgs(bundle) }, ...faces] : faces;
}

/** The build output line for a face that stays closed because its environment could not be read. */
export function unrestorableMessage(face: WindowFace): string {
    return (
        `did not reopen the ${face.kind} face (was pid ${face.pid}): its environment could not be read, so it could ` +
        `come back on another GENESIS_TOOLS_HOME; start it again yourself: ${face.argv.join(" ") || "--window"}`
    );
}

function environmentText(environment: Record<string, string> | undefined): string {
    const pairs = Object.entries(environment ?? {}).map(([key, value]) => `${key}=${value}`);
    return pairs.length > 0 ? ` with ${pairs.join(" ")}` : "";
}

/** Seconds between 1970 and 2001: Swift's JSONEncoder writes a `Date` as seconds since 2001. */
const APPLE_EPOCH_OFFSET_S = 978_307_200;

/**
 * The relay journal's state file (Sources/Host/LinkRelayJournal.swift): the relay writes it right after it claims
 * its lock. Its pid when the relay that holds the lock started at or after `sinceMs`, else null.
 */
export function relayStartedSince(state: unknown, sinceMs: number): number | null {
    if (typeof state !== "object" || state === null || !("pid" in state) || !("startedAt" in state)) {
        return null;
    }

    if (typeof state.pid !== "number" || typeof state.startedAt !== "number") {
        return null;
    }

    return (state.startedAt + APPLE_EPOCH_OFFSET_S) * 1000 >= sinceMs ? state.pid : null;
}

/**
 * Waits until the relay just opened holds its lock. Each window face starts its own relay when it finds none
 * (LinkRelay.ensure), and on 2026-12-10 the faces opened right behind the relay found no lock yet: a face's relay
 * won the lock, the build's relay exited, and the widget and recorder, now older than the relay, took every link
 * for a day and dropped them.
 */
async function waitForRelayClaim(sinceMs: number, timeoutMs = 5000): Promise<number | null> {
    const file = genesisToolsDir("app", "link-relay.json");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(file)) {
            try {
                const pid = relayStartedSince(SafeJSON.parse(readFileSync(file, "utf8")), sinceMs);
                if (pid !== null && isProcessAlive(pid)) {
                    return pid;
                }
            } catch (err) {
                logger.debug({ err, file }, "relaunch: relay state not readable yet");
            }
        }

        await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }

    return null;
}

/** Starts each recorded face from the installed bundle through Launch Services, as `tools hub` does. */
export async function runRelaunch(capture: RelaunchCapture, step: (message: string) => void): Promise<void> {
    for (const dir of new Set([facesRecordDir(), ...capture.recordDirs])) {
        pruneFaceRecords(dir);
    }

    for (const face of capture.unrestorable) {
        logger.warn(
            { pid: face.pid, kind: face.kind, argv: face.argv },
            "relaunch: environment unreadable, left closed"
        );
        step(unrestorableMessage(face));
    }

    const faceEnvironment = openEnvironment();
    // Swift writes startedAt with sub-second precision after this moment; a second of slack covers clock rounding.
    const relayOpenedAt = Date.now() - 1000;

    for (const { step: entry, args } of relaunchCommands(capture, genesisAppBundlePath())) {
        // A newly installed face belongs to the install's environment, including a sandbox home.
        const result = spawnText(args, entry && entry.pid !== null ? faceEnvironment : undefined);

        if (!entry) {
            if (result.code !== 0) {
                logger.warn({ stderr: result.stderr }, "relaunch: link relay did not start");
                continue;
            }

            const relayPid = await waitForRelayClaim(relayOpenedAt);
            if (relayPid === null) {
                logger.warn("relaunch: the link relay did not claim its lock in 5 s; the faces may start before it");
                step("the link relay did not start in 5 s; links may go to a window face until it is reopened");
            } else {
                logger.info({ pid: relayPid }, "relaunch: link relay holds its lock");
            }

            continue;
        }

        const previous = entry.pid === null ? "" : ` (was pid ${entry.pid})`;
        if (result.code !== 0) {
            logger.warn({ pid: entry.pid, args, stderr: result.stderr }, "relaunch: open failed");
            step(`could not open the ${entry.kind} face${previous}: ${result.stderr.trim()}`);
            continue;
        }

        logger.info(
            {
                was: entry.pid,
                kind: entry.kind,
                argv: entry.argv,
                activate: entry.activate,
                environment: entry.environment,
            },
            "relaunch: reopened"
        );
        step(
            `${entry.pid === null ? "started" : "reopened"} the ${entry.kind} face${previous}${environmentText(entry.environment)}: ${entry.argv.join(" ")}`
        );
    }
}
