import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { signalVerified, stillRuns } from "@app/benchmark/lib/signal";
import { Executor } from "@genesiscz/utils/cli/executor";
import { logger } from "@genesiscz/utils/logger";
import { findProcesses } from "@genesiscz/utils/process/processes";
import { type FixtureRow, parseFixtureLog } from "./fixture-log";
import { FIXTURE_SOURCE, fixtureHash } from "./source";
import { benchDir } from "./store";

const { log } = logger.scoped("control-bench");
const EXECUTABLE = "bench-fixture";
const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>${EXECUTABLE}</string>
<key>CFBundleIdentifier</key><string>com.genesiscz.bench-fixture</string>
<key>CFBundleName</key><string>BenchFixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
`;

/** A folder for one trial's files, gone when `use` returns. */
export async function withScratch<T>(prefix: string, use: (folder: string) => Promise<T>): Promise<T> {
    const folder = mkdtempSync(join(tmpdir(), `control-bench-${prefix}-`));
    try {
        return await use(folder);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}

/**
 * The fixture app, built once for each content of its source. A built app stays where it is: macOS checks a program
 * after its first start, and one that was moved or deleted by then has crashed that check before.
 */
export async function ensureFixture(signal?: AbortSignal): Promise<string> {
    const app = benchDir("fixture", fixtureHash(), "BenchFixture.app");
    if (existsSync(app)) {
        return app;
    }

    log.info({ app }, "compiling the bench fixture");
    mkdirSync(dirname(app), { recursive: true });
    const partial = `${app}.partial-${process.pid}`;
    const programs = join(partial, "Contents", "MacOS");
    mkdirSync(programs, { recursive: true });
    writeFileSync(join(partial, "Contents", "Info.plist"), PLIST);
    const swiftc = new Executor({ prefix: "swiftc" });
    const built = await swiftc.exec(["-O", FIXTURE_SOURCE, "-o", join(programs, EXECUTABLE)], {
        signal,
        timeout: { ms: 280_000, reason: "a Swift compile on a loaded Mac" },
    });
    if (!built.success) {
        rmSync(partial, { recursive: true, force: true });
        throw new Error(`The bench fixture did not compile:\n${built.stderr.slice(-2000)}`);
    }

    // Another bench may have finished the same build in the meantime. Its copy is as good.
    if (existsSync(app)) {
        rmSync(partial, { recursive: true, force: true });
    } else {
        renameSync(partial, app);
    }

    return app;
}

export interface RunningFixture {
    pid: number;
    rows(): FixtureRow[];
}

const READY_MS = 20_000;
const QUIT_MS = 3_000;

function isFixture(command: string): boolean {
    return command.includes(EXECUTABLE);
}

async function until<T>(deadlineMs: number, read: () => T | undefined, signal?: AbortSignal): Promise<T | undefined> {
    const deadline = performance.now() + deadlineMs;
    for (;;) {
        signal?.throwIfAborted();
        const value = read();
        if (value !== undefined || performance.now() >= deadline) {
            return value;
        }

        await Bun.sleep(100);
    }
}

/** What `withFixture` asks of the Mac, so a test can stand in for it. */
export interface FixtureHost {
    build(signal?: AbortSignal): Promise<string>;
    open(args: string[], signal?: AbortSignal): Promise<{ success: boolean; stderr: string }>;
    /** The pids of the fixtures started with this text on their command line. */
    find(marker: string, app: string): number[];
    quit(pid: number): Promise<void>;
}

const macHost: FixtureHost = {
    build: ensureFixture,
    open: (args, signal) => new Executor({ prefix: "open" }).exec(args, { signal, timeout: 30_000 }),
    find: (marker, app) =>
        findProcesses({ command: marker })
            .filter((entry) => entry.command?.startsWith(join(app, "Contents", "MacOS", EXECUTABLE)))
            .map((entry) => entry.pid),
    async quit(pid) {
        signalVerified(pid, isFixture, "SIGTERM");
        const gone = await until(QUIT_MS, () => (stillRuns(pid, isFixture) ? undefined : true));
        if (!gone) {
            signalVerified(pid, isFixture, "SIGKILL");
        }
    },
};

/** Starts the fixture in the background on one scene, and ends it when `use` returns. */
export async function withFixture<T>(
    options: { scene: string; args?: string[]; seed: number; folder: string; signal?: AbortSignal },
    use: (fixture: RunningFixture) => Promise<T>,
    host: FixtureHost = macHost
): Promise<T> {
    const app = await host.build(options.signal);
    const logPath = join(options.folder, "fixture.jsonl");
    const errorPath = join(options.folder, "fixture.err");
    writeFileSync(logPath, "");
    const rows = () => parseFixtureLog(readFileSync(logPath, "utf8"));
    // Only the ready row tells the pid. Until then this folder on the command line says which process is ours.
    const marker = `--trial ${options.folder}`;
    let pid: number | undefined;
    try {
        // `open -g` starts it without activation, so the app the user works in keeps the keyboard.
        const opened = await host.open(
            [
                ...["-n", "-g", "--stdout", logPath, "--stderr", errorPath, app, "--args"],
                ...["--trial", options.folder, "--scene", options.scene, "--seed", String(options.seed)],
                ...(options.args ?? []),
            ],
            options.signal
        );
        if (!opened.success) {
            throw new Error(`The bench fixture did not open: ${opened.stderr.trim()}`);
        }

        const first = await until(
            READY_MS,
            () => rows().find((r) => r.kind === "ready" || r.kind === "error"),
            options.signal
        );
        if (first?.kind !== "ready") {
            const detail = first?.kind === "error" ? first.error : `no window after ${READY_MS / 1000} s`;
            throw new Error(`The bench fixture did not start: ${detail}`);
        }

        pid = first.pid;
        return await use({ pid, rows });
    } finally {
        for (const running of pid === undefined ? host.find(marker, app) : [pid]) {
            await host.quit(running);
        }
    }
}
