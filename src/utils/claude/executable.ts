import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { endDetachedGroup } from "@genesiscz/utils/process/killWithEscalation";

/** Where Claude Code's installers put the binary when the shell that runs us has no PATH entry for it. */
export function claudeInstallLocations(home: string = homedir()): string[] {
    return [
        join(home, ".local", "bin", "claude"),
        join(home, ".claude", "local", "claude"),
        join(home, ".bun", "bin", "claude"),
        join(home, ".npm-global", "bin", "claude"),
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
    ];
}

export interface FindClaudeExecutableDeps {
    which: (name: string) => string | null;
    isExecutable: (path: string) => boolean;
    /** `command -v claude` in the user's interactive shell, so a PATH set only in an rc file counts. */
    shellLookup: () => Promise<string | null>;
    /** True when the file runs as Claude Code (`--version` answers). An executable file alone proves nothing. */
    answers: (path: string) => Promise<boolean>;
    home: string;
}

const SHELL_LOOKUP_TIMEOUT_MS = 3000;
const VERSION_PROBE_TIMEOUT_MS = 5000;
const VERSION_SAMPLE_CHARS = 200;

/**
 * Uses the user's rc files when Claude's PATH entry exists only in an interactive shell. Detached, so the shell leads
 * its own process group and anything an rc file starts ends with it.
 */
function spawnShellLookup(shell: string) {
    return Bun.spawn({ cmd: [shell, "-ic", "command -v claude"], stdio: ["ignore", "pipe", "ignore"], detached: true });
}

/** Bounds shell startup, stdout and exit together; lookup failure only skips the optional CLI. */
export async function interactiveShellLookup(
    opts: { spawn?: typeof spawnShellLookup; timeoutMs?: number } = {}
): Promise<string | null> {
    const shell = env.paths.getShell("/bin/sh");
    let proc: ReturnType<typeof spawnShellLookup> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outputOpen = true;

    try {
        proc = (opts.spawn ?? spawnShellLookup)(shell);
        const output = new Response(proc.stdout).text().finally(() => {
            outputOpen = false;
        });
        const [stdout] = await Promise.race([
            Promise.all([output, proc.exited]),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timeout")), opts.timeoutMs ?? SHELL_LOOKUP_TIMEOUT_MS);
            }),
        ]);
        // An rc file may print to stdout; only a clean exit whose last line is an absolute path counts (an alias or
        // function name cannot be spawned).
        const last = stdout.trim().split("\n").pop()?.trim() ?? "";

        return proc.exitCode === 0 && (isAbsolute(last) || win32.isAbsolute(last)) ? last : null;
    } catch (error) {
        logger.debug({ error, shell }, "[findClaudeExecutable] interactive shell lookup failed");
        return null;
    } finally {
        clearTimeout(timer);
        if (proc) {
            endDetachedGroup(proc, { outputOpen, what: "claude shell lookup" });
            proc.kill();
        }
    }
}

/** Follows installer symlinks, but rejects stale files and directories without spawning them. */
function isExecutable(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
    } catch (error) {
        logger.debug({ error, path }, "[findClaudeExecutable] unusable install candidate");
        return false;
    }
}

/**
 * Runs `<path> --version` and expects exit 0 (the banner varies: a patched build prints "Claude Code++", an older one "Claude Mod"). cmux puts its own `claude` wrapper on PATH in every
 * cmux terminal; without a real Claude Code that wrapper prints "Error: claude not found in PATH" and exits 127, so
 * `tools update` ran every plugin step against it (2026-11-30, a Mac with no Claude Code). Detached, so the
 * probe leads its own process group and a wrapper's child ends with it.
 */
export async function claudeAnswersVersion(path: string, opts: { timeoutMs?: number } = {}): Promise<boolean> {
    let proc: ReturnType<typeof spawnVersionProbe> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outputOpen = true;

    try {
        proc = spawnVersionProbe(path);
        const output = stdoutSample(proc.stdout, VERSION_SAMPLE_CHARS).finally(() => {
            outputOpen = false;
        });
        const [stdout] = await Promise.race([
            Promise.all([output, proc.exited]),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timeout")), opts.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS);
            }),
        ]);
        const answers = proc.exitCode === 0;

        if (!answers) {
            logger.debug(
                { path, exitCode: proc.exitCode, stdout: stdout.slice(0, 200) },
                "[findClaudeExecutable] candidate does not answer as Claude Code"
            );
        }

        return answers;
    } catch (error) {
        logger.debug({ error, path }, "[findClaudeExecutable] --version probe failed");
        return false;
    } finally {
        clearTimeout(timer);
        if (proc) {
            endDetachedGroup(proc, { outputOpen, what: "claude --version probe" });
            proc.kill();
        }
    }
}

/** Drains a stream and keeps only its first `limit` characters, so a probe that never stops printing cannot grow memory. */
async function stdoutSample(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let sample = "";

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            return sample;
        }

        if (sample.length < limit) {
            sample = (sample + decoder.decode(value, { stream: true })).slice(0, limit);
        }
    }
}

function spawnVersionProbe(path: string) {
    return Bun.spawn({ cmd: [path, "--version"], stdio: ["ignore", "pipe", "ignore"], detached: true });
}

const defaultDeps: FindClaudeExecutableDeps = {
    which: (name) => Bun.which(name),
    isExecutable,
    shellLookup: interactiveShellLookup,
    answers: claudeAnswersVersion,
    home: homedir(),
};

/**
 * The absolute path of the `claude` binary, or null when this Mac has none we can spawn. PATH first, then the
 * installers' own folders, then the user's interactive shell. `findClaudeCommand` answers a different question (the
 * shell command a user types, which may be an alias such as `ccc`); a `Bun.spawn` needs a real file.
 */
export async function findClaudeExecutable(deps: Partial<FindClaudeExecutableDeps> = {}): Promise<string | null> {
    const d = { ...defaultDeps, ...deps };
    const tried = new Set<string>();
    const runs = async (path: string): Promise<boolean> => {
        if (tried.has(path)) {
            return false;
        }

        tried.add(path);
        return d.answers(path);
    };

    const onPath = d.which("claude");

    if (onPath && (await runs(onPath))) {
        return onPath;
    }

    for (const path of claudeInstallLocations(d.home)) {
        if (d.isExecutable(path) && (await runs(path))) {
            logger.debug(
                { path, onPath },
                "[findClaudeExecutable] claude on PATH does not run, found it in an install folder"
            );
            return path;
        }
    }

    const fromShell = await d.shellLookup();
    logger.debug({ path: fromShell }, "[findClaudeExecutable] interactive shell lookup");

    return fromShell && d.isExecutable(fromShell) && (await runs(fromShell)) ? fromShell : null;
}
