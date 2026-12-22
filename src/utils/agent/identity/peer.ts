import { harnessDriver, harnessOfRuntimeAgent } from "@genesiscz/utils/ai/providers/harness-index";
import type { PeerSessionPart } from "@genesiscz/utils/harness/parts";
import { logger } from "@genesiscz/utils/logger";
import { classifyCommand, runtimeAgentOfCommand } from "@genesiscz/utils/process/classify";
import { readProcessCwd } from "@genesiscz/utils/process/cwd";
import {
    ancestry,
    type ProcessEntry,
    readProcessEnvironment,
    readProcessEnvKeys,
} from "@genesiscz/utils/process/processes";
import { findLoopbackClientPids, type ProcessInfo, readProcessInfo } from "@genesiscz/utils/process/socket-owner";
import { profiler } from "@genesiscz/utils/profile";
import { callerEnvKeys } from "./enrichers";
import { envHosts, resolveEnvHost } from "./env";
import type { CallerAgent, PeerQuery, ScopedCaller } from "./types";

const { log } = logger.scoped("agent-context");
const prof = profiler.scope("agent-context");

/** A remote MCP caller as the gateway sees it: the process that holds the client end of the connection. */
export interface PeerCaller extends ScopedCaller {
    pid: number | null;
    processName: string | null;
    /** The keys the enrichers read, from THIS process's own env (`callerEnvKeys`); `{}` when none was readable. */
    env: Readonly<Record<string, string>>;
}

/** The host chain's order (outer host first), used to pick among several host processes on one socket. */
function precedence(agent: CallerAgent): number {
    return envHosts().findIndex((host) => host.agent === agent);
}

/**
 * How a calling process of this runtime agent names its session, from its harness driver's `peer` part (Claude by its
 * session registry, Codex by the one rollout it holds open). Copilot and an unknown process have no harness, so none.
 */
function peerPartOf(agent: CallerAgent): PeerSessionPart | null {
    const harness = harnessOfRuntimeAgent(agent);
    return harness ? harnessDriver(harness).parts.peer : null;
}

function peerSessionOf(
    info: ProcessInfo,
    agent: CallerAgent,
    query: Pick<PeerQuery, "registryDirOf"> = {}
): string | null {
    const harness = harnessOfRuntimeAgent(agent);
    const part = peerPartOf(agent);

    if (!harness || !part?.supported) {
        return null;
    }

    return part.sessionOf(info, query.registryDirOf?.(harness));
}

/** Whether the gateway can name the session of a calling process of this runtime agent, so its MCP client may use HTTP. */
export function callerSessionReadable(agent: CallerAgent): boolean {
    return peerPartOf(agent)?.supported === true;
}

const UNKNOWN: PeerCaller = { agent: "unknown", sessionId: null, cwd: null, pid: null, processName: null, env: {} };

interface Candidate {
    info: ProcessInfo;
    agent: CallerAgent;
    sessionId: string | null;
}

/**
 * The one host process among several on the same socket, whatever order the kernel lists them in: a process that
 * names its session beats one that cannot (an inherited socket in a parent that left no trace), then the host chain's
 * order (outer host first), then the lower pid.
 */
function pickHost(candidates: Candidate[]): Candidate {
    return [...candidates].sort(
        (a, b) =>
            Number(b.sessionId !== null) - Number(a.sessionId !== null) ||
            precedence(a.agent) - precedence(b.agent) ||
            a.info.pid - b.info.pid
    )[0];
}

/**
 * The one owner of the socket when it is no host process: a command an agent started that calls the gateway itself
 * (`tools scripts call`, a persisted script). Its own environment names its host as it would for a local run of a
 * tool, so the caller is the session that started it. A process whose environment names no host stays unknown.
 */
function commandCaller(info: ProcessInfo): Candidate {
    const environment = readProcessEnvironment(info.pid);
    const host = environment ? resolveEnvHost(environment) : null;
    const agent = host?.agent ?? "unknown";

    if (agent !== "unknown") {
        log.debug({ pid: info.pid, name: info.name, agent }, "agent-context: the caller's own env names its host");
    }

    return { info, agent, sessionId: host?.sessionId ?? null };
}

/** The host process that holds the client end of this connection, and what it is running. */
export function readPeerCaller(query: PeerQuery): PeerCaller {
    return prof.measure("gateway.resolveCallerFromPeer", () => {
        const pids = findLoopbackClientPids({ clientPort: query.clientPort, serverPort: query.serverPort });
        const infos = pids.map(readProcessInfo).filter((info): info is ProcessInfo => info !== null);
        const hosts: Candidate[] = infos.flatMap((info) => {
            const agent = runtimeAgentOfCommand(info.name);
            return agent ? [{ info, agent, sessionId: peerSessionOf(info, agent, query) }] : [];
        });
        const lone = infos.length === 1 ? infos[0] : undefined;
        const chosen = hosts.length > 0 ? pickHost(hosts) : lone && commandCaller(lone);

        if (!chosen) {
            log.info({ clientPort: query.clientPort, owners: pids }, "gateway caller has no single owning process");
            return UNKNOWN;
        }

        if (hosts.length > 1) {
            log.debug(
                { owners: hosts.map((host) => ({ pid: host.info.pid, agent: host.agent })), chosen: chosen.info.pid },
                "agent-context: several host processes share the caller's socket"
            );
        }

        // The caller's account stamp, terminals and host thread come from ITS env, by the enrichers' own key names.
        const env = readProcessEnvKeys(
            chosen.info.pid,
            callerEnvKeys({ agent: chosen.agent, sessionId: chosen.sessionId })
        );

        return {
            agent: chosen.agent,
            sessionId: chosen.sessionId,
            cwd: readProcessCwd(chosen.info.pid),
            pid: chosen.info.pid,
            processName: chosen.info.name,
            env,
        };
    });
}

/** The agent a process works for, and what shows it. */
export interface AgentBehind {
    /** The harness as `whoIsCalling` names it (`claude-code`, `codex`), or the CLI's own name for one it does not know. */
    harness: string;
    sessionId: string | null;
    /** The process that shows it: the asked one by its environment, or an ancestor by its command line. */
    pid: number;
    by: "environment" | "ancestor";
}

export interface AgentBehindOptions {
    /**
     * False for a process whose environment says nothing about who works in it: an app that `open` started keeps the
     * environment of the shell that ran `open`, so the user's own window can carry an agent's variables.
     */
    environment?: boolean;
    readEnvironment?: (pid: number) => Record<string, string> | null;
    /** The process and its parents, nearest first. */
    readChain?: (pid: number) => Pick<ProcessEntry, "pid" | "command">[];
}

/** An agent's own process, one of its helpers (`codex app-server`) or the shell it runs a tool call in. */
function agentOfAncestor(entry: Pick<ProcessEntry, "pid" | "command">): AgentBehind | null {
    const found = entry.command ? classifyCommand(entry.command) : null;

    if (!found?.provider || (found.kind !== "agent" && found.kind !== "shell")) {
        return null;
    }

    const agent = found.provider === "cursor-agent" ? null : harnessDriver(found.provider).parts.host.agent;
    const info = agent && !found.sessionId ? readProcessInfo(entry.pid) : null;

    return {
        harness: agent ?? found.provider,
        sessionId: found.sessionId ?? (agent && info ? peerSessionOf(info, agent) : null),
        pid: entry.pid,
        by: "ancestor",
    };
}

/**
 * The agent behind a running process, whatever that process says about itself: its environment names the host as it
 * would for a tool the agent runs, else the nearest agent among its parents. Null for a person's process.
 *
 * It finds an agent that did not say so. It is no wall against a program that hides on purpose: one that clears its
 * environment and leaves its parent looks like the user's own, and it could write the user's files directly as well.
 */
export function agentBehindProcess(pid: number, options: AgentBehindOptions = {}): AgentBehind | null {
    return prof.measure("identity.agentBehindProcess", () => {
        const environment =
            options.environment === false ? null : (options.readEnvironment ?? readProcessEnvironment)(pid);
        const host = environment ? resolveEnvHost(environment) : null;

        if (host?.isInAgent && host.agent && host.agent !== "unknown") {
            return { harness: host.agent, sessionId: host.sessionId ?? null, pid, by: "environment" };
        }

        for (const entry of (options.readChain ?? ancestry)(pid)) {
            const agent = agentOfAncestor(entry);

            if (agent) {
                return agent;
            }
        }

        return null;
    });
}
