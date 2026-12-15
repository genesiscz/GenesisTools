import { accountOfEnv } from "@genesiscz/utils/ai/account-env";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { sendToSession } from "@genesiscz/utils/ai/live-sessions/input";
import { notePlannedQuit } from "@genesiscz/utils/ai/live-sessions/planned-quit";
import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { runCmux } from "@genesiscz/utils/cmux/lib/cli";
import { surfaceTargetArgs } from "@genesiscz/utils/cmux/lib/target";
import { liveTree } from "@genesiscz/utils/cmux/live-layout";
import { writeSurfaceInput } from "@genesiscz/utils/cmux/surface-input";
import { logger } from "@genesiscz/utils/logger";
import { isAgentProcess } from "@genesiscz/utils/process/classify";
import {
    childPids,
    descendantPids,
    type ProcessEntry,
    processesOnTty,
    readProcess,
    readProcessEnvironment,
} from "@genesiscz/utils/process/processes";
import { isShellProgram } from "@genesiscz/utils/shell/programs";
import { pickSessionAccount, sessionAgent } from "./session-agents";
import { type AdoptedSession, surfaceTarget } from "./session-close";
import { liveSessionCloseIO } from "./session-close-live";
import type { RestartIO, RunningItem } from "./session-restart";
import type { SessionStore } from "./session-store";

const { log } = logger.scoped("cmux-session");

/** How many lines of the tab the question is looked for in: it is the last thing the launcher printed. */
const QUESTION_LINES = 30;
/** How many lines of the tab are read for the agent's prompt: its box sits above the status lines. */
const PROMPT_LINES = 80;

function where(subject: AdoptedSession): string[] {
    return surfaceTargetArgs(surfaceTarget(subject));
}

async function typeInto(
    subject: AdoptedSession,
    input: Pick<Parameters<typeof writeSurfaceInput>[0], "text" | "keys">
): Promise<void> {
    const wrote = await writeSurfaceInput({ where: where(subject), ...input });

    if (!wrote.ok) {
        throw new Error(wrote.detail);
    }
}

async function screenOf(subject: AdoptedSession, lines: number): Promise<string | null> {
    const screen = await runCmux(["read-screen", ...where(subject), "--lines", String(lines)]);

    if (screen.code !== 0) {
        log.debug({ surface: subject.surface, stderr: screen.stderr.trim() }, "the tab could not be read");
        return null;
    }

    return screen.stdout;
}

function agentProcess(subject: AdoptedSession): ProcessEntry | undefined {
    if (!subject.tty) {
        return undefined;
    }

    return processesOnTty(subject.tty).find(
        (entry) => entry.command !== null && !entry.zombie && isAgentProcess(entry.command, subject.agent)
    );
}

/** A command line short enough to read: one line, and for a tool shell only what it runs, not the setup before it. */
function shownCommand(command: string): string {
    const flat = command.replace(/\s+/g, " ").trim();
    const ran = flat.includes("shell-snapshots") ? (flat.split(" eval ").at(-1) ?? flat) : flat;

    return ran.length > 200 ? `${ran.slice(0, 199)}…` : ran;
}

/** Bind a restart to live cmux, the process table and the session input guard, on top of the close operations. */
export function liveSessionRestartIO(store: SessionStore): RestartIO {
    return {
        ...liveSessionCloseIO(store),
        async accountNamed(agent, requested) {
            const accounts = (await AiConfigStore.readOnly()).accounts();

            return pickSessionAccount({ agent: sessionAgent(agent), accounts, requested }).name;
        },
        async liveAccount(subject) {
            const agent = agentProcess(subject);
            const env = agent ? readProcessEnvironment(agent.pid) : null;

            return env ? accountOfEnv(env, subject.agent).account : null;
        },
        async sessionTitle(subject) {
            const wanted = subject.surfaceId.toLowerCase();
            const surface = [...(await liveTree()).surfaces.values()].find(
                (entry) => entry.id?.toLowerCase() === wanted
            );

            return surface?.title ?? null;
        },
        async readPrompt(subject) {
            const prompt = harnessDriver(subject.agent).parts.prompt;
            const screen = prompt.supported ? await screenOf(subject, PROMPT_LINES) : null;

            return prompt.supported && screen !== null ? prompt.read(screen) : null;
        },
        keepsDraft: (agent) => harnessDriver(agent).parts.prompt.supported,
        async clearDraft(subject) {
            const prompt = harnessDriver(subject.agent).parts.prompt;

            await typeInto(subject, { keys: prompt.supported ? [...prompt.clearKeys] : [] });
        },
        typeDraft: (subject, text) => typeInto(subject, { text }),
        async runningItems(subject) {
            const agent = agentProcess(subject);
            const items: RunningItem[] = [];

            // A command the agent runs sits under a shell that is the agent's child; an MCP server is its child too,
            // but no shell.
            for (const pid of agent ? childPids(agent.pid) : []) {
                const shell = readProcess(pid);

                if (!shell?.command || !isShellProgram(shell.command)) {
                    continue;
                }

                const below = descendantPids(pid);
                const leaves = below.filter((id) => childPids(id).length === 0).flatMap((id) => readProcess(id) ?? []);

                for (const entry of leaves.length > 0 ? leaves : [shell]) {
                    items.push({
                        pid: entry.pid,
                        command: shownCommand(entry.command ?? entry.name),
                        startedAt: entry.startMs,
                    });
                }
            }

            return items;
        },
        async launcherQuestion(subject) {
            const question = harnessDriver(subject.agent).parts.launch.quitQuestion;
            const screen = question ? await screenOf(subject, QUESTION_LINES) : null;

            if (!question || screen === null) {
                return null;
            }

            // The last one the launcher printed: an answered question stays on the screen above the next one.
            const tail = screen.trimEnd().split("\n").slice(-QUESTION_LINES).join("\n");

            return question.shows.test(tail) ? question.decline : null;
        },
        pressKey: (subject, key) => typeInto(subject, { keys: [key] }),
        typeLine: (subject, line) => typeInto(subject, { keys: [{ text: line }, "enter"] }),
        notePlannedQuit: (subject) => notePlannedQuit(subject.agent, subject.sessionId),
        async say(subject, text) {
            const outcome = await sendToSession({
                sessionId: subject.sessionId,
                text,
                submit: true,
                provider: subject.agent,
            });

            return outcome.delivered ? { sent: true } : { sent: false, reason: outcome.detail };
        },
    };
}
