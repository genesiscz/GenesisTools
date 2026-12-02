import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { listProcesses, readProcessEnvKeys } from "@genesiscz/utils/process/processes";

/** A tmux server process of this user, as the socket heal sees it. */
export interface TmuxServerProcess {
    pid: number;
    command: string;
    /** The `TMUX_TMPDIR` the server was started with: it decides which folder holds its socket. */
    tmpdir: string | undefined;
}

export interface SocketHealDeps {
    /** Whether the default server answers: `absent` is tmux's own "no server running" or "error connecting" reply. */
    probe(): Promise<"reachable" | "absent" | "unknown">;
    /** The tmux servers of this user. */
    servers(): TmuxServerProcess[];
    /** Whether a server's command line names the default socket, so no `-L` and no `-S`. */
    isDefaultServerCommand(command: string): boolean;
    /** This process's `TMUX_TMPDIR`: tmux puts the socket folder there, or in `/tmp` when it is not set. */
    tmpdir: string | undefined;
    uid: number;
    signal(pid: number): void;
    ensureSocketDir(dir: string): void;
    now(): number;
    sleep(ms: number): Promise<void>;
}

export type SocketHeal =
    /** The default server answers: nothing to do. */
    | { kind: "reachable" }
    /** tmux gave an answer that is not an absent server (permission denied, a hung call): left alone. */
    | { kind: "unknown" }
    /** Nothing answers and no tmux server of this user runs on the default socket: the absence is real. */
    | { kind: "no-server" }
    /** Several servers could own the default socket, so none is signalled. */
    | { kind: "ambiguous"; pids: number[] }
    /** The one server was signalled less than the minimum gap ago. */
    | { kind: "throttled"; pid: number }
    /** The server was signalled and answers again. */
    | { kind: "restored"; pid: number }
    /** The server was signalled and still does not answer. */
    | { kind: "unrestored"; pid: number };

export interface SocketHealOptions {
    /** Shortest time between two signals to the same process; a signal that did not help is not repeated at once. */
    minSignalGapMs?: number;
    /** How long to wait for the server to answer after the signal. */
    settleMs?: number;
}

const DEFAULT_MIN_SIGNAL_GAP_MS = 30_000;
const DEFAULT_SETTLE_MS = 1_500;
const SETTLE_STEP_MS = 100;

export function defaultTmuxSocketPath(input: { tmpdir: string | undefined; uid: number }): string {
    return join(input.tmpdir ?? "/tmp", `tmux-${input.uid}`, "default");
}

/**
 * Brings back the socket of a tmux server that is alive while its socket is gone or replaced. Something removes
 * `<TMUX_TMPDIR>/tmux-<uid>/default` under a running server: every tmux client then reports "no server running" and the
 * dashboard's terminals show no sessions, although the server still holds them. A tmux server that gets SIGUSR1
 * creates its socket again at the same path, so a server that is alive but not reachable gets that signal.
 *
 * Only a server that fits all of these is signalled: tmux names the default socket in its command line, the server
 * was started with this process's TMUX_TMPDIR, it belongs to this user, it has child processes (a client never
 * has any), and it is the only one that fits. SIGUSR1 ends a process that does not handle it, so any doubt means no
 * signal.
 */
export function createSocketHealer(deps: SocketHealDeps, options: SocketHealOptions = {}): () => Promise<SocketHeal> {
    const minGap = options.minSignalGapMs ?? DEFAULT_MIN_SIGNAL_GAP_MS;
    const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    let lastSignalAt: number | null = null;

    return async function ensureDefaultSocket(): Promise<SocketHeal> {
        const state = await deps.probe();

        if (state === "reachable") {
            return { kind: "reachable" };
        }

        if (state === "unknown") {
            return { kind: "unknown" };
        }

        const owners = deps
            .servers()
            .filter(
                (server) => deps.isDefaultServerCommand(server.command) && (server.tmpdir ?? "") === (deps.tmpdir ?? "")
            );

        if (owners.length === 0) {
            return { kind: "no-server" };
        }

        if (owners.length > 1) {
            return { kind: "ambiguous", pids: owners.map((server) => server.pid) };
        }

        const { pid } = owners[0];

        if (lastSignalAt !== null && deps.now() - lastSignalAt < minGap) {
            return { kind: "throttled", pid };
        }

        lastSignalAt = deps.now();
        const socket = defaultTmuxSocketPath({ tmpdir: deps.tmpdir, uid: deps.uid });
        deps.ensureSocketDir(dirname(socket));
        logger.warn(
            { pid, socket },
            "tmux server is alive but its socket does not answer: sending SIGUSR1 to recreate it"
        );
        deps.signal(pid);

        const deadline = deps.now() + settleMs;

        while (deps.now() < deadline) {
            await deps.sleep(Math.min(SETTLE_STEP_MS, deadline - deps.now()));

            if ((await deps.probe()) === "reachable") {
                return { kind: "restored", pid };
            }
        }

        logger.warn({ pid, socket }, "tmux server still does not answer after SIGUSR1");
        return { kind: "unrestored", pid };
    };
}

/** What the heal needs from this machine apart from asking tmux, which the caller supplies. */
export function realSocketDeps(): Omit<SocketHealDeps, "probe" | "isDefaultServerCommand"> {
    const uid = process.getuid?.() ?? -1;

    return {
        tmpdir: env.get("TMUX_TMPDIR") || undefined,
        uid,
        servers: () => {
            const all = listProcesses({ commands: true });
            const parents = new Set(all.map((entry) => entry.ppid));

            return all
                .filter(
                    (entry) =>
                        entry.uid === uid &&
                        !entry.zombie &&
                        parents.has(entry.pid) &&
                        /^tmux:?$/.test(basename((entry.command ?? entry.name).trim().split(/\s+/)[0] ?? ""))
                )
                .map((entry) => ({
                    pid: entry.pid,
                    command: entry.command ?? entry.name,
                    tmpdir: readProcessEnvKeys(entry.pid, ["TMUX_TMPDIR"]).TMUX_TMPDIR,
                }));
        },
        signal: (pid) => {
            // pid-verified: a live command match: the pid comes from this call's process list, kept only when it is this user's one tmux server on the default socket with this TMUX_TMPDIR and child processes.
            process.kill(pid, "SIGUSR1");
        },
        ensureSocketDir: (dir) => {
            try {
                mkdirSync(dir, { mode: 0o700 });
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
                    logger.debug({ error, dir }, "tmux socket folder could not be made");
                }
            }
        },
        now: () => Date.now(),
        sleep: (ms) => Bun.sleep(ms),
    };
}
