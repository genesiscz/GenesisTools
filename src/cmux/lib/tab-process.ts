import { accountOfEnv } from "@genesiscz/utils/ai/account-env";
import { type AccountProviderAlias, isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { classifyCommand, isAgentProcess, runsAgent } from "@genesiscz/utils/process/classify";
import { type ProcessEntry, processesOnTty, readProcessEnvironment } from "@genesiscz/utils/process/processes";
import { isInteractiveShellCommand, isShellProgram } from "@genesiscz/utils/shell/programs";

/**
 * What runs in a tab, from its tty's processes. This is the one place that reads an agent off a command line: it
 * asks `classifyCommand` (src/utils/process/classify.ts), which knows binary paths, node and bun wrappers, the
 * GenesisTools.app launcher and every resume flag (`--resume`, `-r`, `--session-id`, `resume`, `--resume=`).
 * Four hand-rolled readers did this before, each with its own subset (review F27).
 */

/** An agent session running on a tty, read off its process command line. */
export interface TtyAgent {
    kind: AccountProviderAlias;
    sessionId?: string;
}

/**
 * The ttys where this user runs exactly one process, and it is a shell: the tab's own login shell, waiting at
 * its prompt. Any other process (an agent, an ssh, a `tail -f`, a background job) makes the tab busy, and so
 * does a SECOND shell: a script that runs under `bash` and waits for input looks like a shell by name, and
 * typing into it would feed its stdin (2026-10-14, caught by the live proof). `login` is root's, so it is not
 * counted.
 */
export function idleShellTtys(processes: ProcessEntry[], uid: number): Set<string> {
    const byTty = new Map<string, ProcessEntry[]>();

    for (const entry of processes) {
        if (entry.tty && entry.uid === uid && !entry.zombie) {
            byTty.set(entry.tty, [...(byTty.get(entry.tty) ?? []), entry]);
        }
    }

    const idle = new Set<string>();

    for (const [tty, entries] of byTty) {
        if (entries.length === 1 && isShellProgram(entries[0].name)) {
            idle.add(tty);
        }
    }

    return idle;
}

/** What stays in an agent's terminal when the agent quits: the shell it returns to, or nothing (the terminal closes). */
export type ShellAfterQuit =
    | { stays: true; shell: string }
    /** `root`: the terminal's own command (the outermost process of the agent's user on it), which ends with the agent. */
    | { stays: false; root: string };

/** A command line short enough for a note: one line, at most 160 characters. */
function oneLine(command: string): string {
    const flat = command.replace(/\s+/g, " ").trim();

    return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

/**
 * Whether a shell stays in the agent's terminal (a tab, a tmux pane) once the agent quits, from the agent's ancestry:
 * the agent first, then its parent, and so on (`ancestry(pid)`). A shell stays when a process above the agent on the
 * same terminal is a shell at its own prompt. A shell that runs a `-c` line or a script ends with the agent, though its
 * name says shell: `tools claude run` starts Claude through `zsh -ic 'exec …'`, `tmux new '<command>'` runs the
 * command through `zsh -c`, and a wrapper script runs under `bash <script>`. With no shell at its prompt, the
 * terminal's own command is the agent or its launcher, and the terminal closes with it. Null when it cannot be told:
 * the agent has no terminal, the chain ends before it leaves the terminal, or a shell above the agent has no readable
 * command line.
 */
export function shellLeftAfterQuit(chain: readonly ProcessEntry[]): ShellAfterQuit | null {
    const [agent, ...above] = chain;

    if (!agent?.tty) {
        return null;
    }

    let root = agent;

    for (const entry of above) {
        if (entry.tty !== agent.tty) {
            return { stays: false, root: oneLine(root.command ?? root.name) };
        }

        if (entry.command === null) {
            if (isShellProgram(entry.name)) {
                return null;
            }
        } else if (isInteractiveShellCommand(entry.command)) {
            return { stays: true, shell: oneLine(entry.command) };
        }

        // Root's `login` in front of a tab's shell is the terminal's, not the agent's command.
        if (entry.uid === agent.uid) {
            root = entry;
        }
    }

    return null;
}

/** The agent process a command line runs (`/…/claude --resume <id>`, `grok -r <id>`), its session lower-cased. */
export function agentOfCommand(command: string): TtyAgent | undefined {
    const proc = classifyCommand(command);

    // A wrapper (node or bun running the agent's script, a versioned binary) runs the agent too.
    if (
        (proc.kind !== "agent" && proc.kind !== "wrapper") ||
        // A codex-* helper with no session is a service; a versioned codex binary resuming a session is the agent.
        proc.service ||
        !proc.provider ||
        !isAccountProviderAlias(proc.provider)
    ) {
        return undefined;
    }

    return { kind: proc.provider, ...(proc.sessionId ? { sessionId: proc.sessionId.toLowerCase() } : {}) };
}

/** Does this command line run the agent, as its process or through the `tools <agent>` launcher? */
export function commandRunsAgent(command: string, agent: AccountProviderAlias): boolean {
    return runsAgent(command, agent);
}

/** The agent each busy tty runs, from the first agent command line on it (`/…/grok -r <id>`, `claude --resume <id>`). */
export function agentsOnTtys(processes: ProcessEntry[], uid: number): Map<string, TtyAgent> {
    const agents = new Map<string, TtyAgent>();

    for (const entry of processes) {
        if (!entry.tty || entry.uid !== uid || entry.zombie || !entry.command || agents.has(entry.tty)) {
            continue;
        }

        const agent = agentOfCommand(entry.command);

        if (agent) {
            agents.set(entry.tty, agent);
        }
    }

    return agents;
}

/** Every recognized running session id → its tty or `(no tty)`, including agents sharing a tty and headless runs. */
export function runningAgentSessions(processes: ProcessEntry[], uid: number): Map<string, string> {
    const sessions = new Map<string, string>();

    for (const entry of processes) {
        if (entry.uid !== uid || entry.zombie || !entry.command) {
            continue;
        }

        const agent = agentOfCommand(entry.command);

        if (agent?.sessionId) {
            sessions.set(agent.sessionId, entry.tty ?? "(no tty)");
        }
    }

    return sessions;
}

/** The agent's own process on a terminal now (not its launcher, not a zombie); undefined when none runs there. */
export function agentProcessOnTty(
    tty: string | null,
    agent: AccountProviderAlias,
    onTty: (tty: string) => ProcessEntry[] = processesOnTty
): ProcessEntry | undefined {
    if (!tty) {
        return undefined;
    }

    return onTty(tty).find((entry) => entry.command !== null && !entry.zombie && isAgentProcess(entry.command, agent));
}

/** The session id of the agent on a terminal now, read off its command line (lower-cased); null when none is told. */
export function agentSessionOnTty(tty: string | null, agent: AccountProviderAlias): string | null {
    const running = agentProcessOnTty(tty, agent);

    return running?.command ? (agentOfCommand(running.command)?.sessionId ?? null) : null;
}

/** Whether a shell owns the terminal: this user's only process there is a shell at its prompt (`idleShellTtys`). */
export function shellReadyOnTty(tty: string | null): boolean {
    const uid = globalThis.process.getuid?.();

    return tty !== null && uid !== undefined && idleShellTtys(processesOnTty(tty), uid).size > 0;
}

/**
 * The account the agent on a terminal runs as now, read from its own environment: the launcher sets it there, and a
 * restart onto another account changes it. Null when no agent runs there, or it names none (a keychain login).
 */
export function liveAccountOnTty(
    tty: string | null,
    agent: AccountProviderAlias,
    onTty?: (tty: string) => ProcessEntry[]
): string | null {
    const running = agentProcessOnTty(tty, agent, onTty);
    const environment = running ? readProcessEnvironment(running.pid) : null;

    return environment ? accountOfEnv(environment, agent).account : null;
}
