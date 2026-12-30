import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { sendToSession } from "@genesiscz/utils/ai/live-sessions/input";
import { cancelPlannedQuit, notePlannedQuit } from "@genesiscz/utils/ai/live-sessions/planned-quit";
import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { liveTree } from "@genesiscz/utils/cmux/live-layout";
import { ancestry, childPids, descendantPids, readProcess } from "@genesiscz/utils/process/processes";
import { isShellProgram } from "@genesiscz/utils/shell/programs";
import { pickSessionAccount, sessionAgent } from "./session-agents";
import { liveSessionCloseIO } from "./session-close-live";
import type { RestartIO, RunningItem } from "./session-restart";
import type { SessionStore } from "./session-store";
import { sessionTerminal } from "./session-terminal";
import {
    agentProcessOnTty,
    agentSessionOnTty,
    liveAccountOnTty,
    shellLeftAfterQuit,
    shellReadyOnTty,
} from "./tab-process";

/** How many lines of the tab the question is looked for in: it is the last thing the launcher printed. */
const QUESTION_LINES = 30;
/** How many lines of the tab are read for the agent's prompt: its box sits above the status lines. */
const PROMPT_LINES = 80;

/** A command line short enough to read: one line, and for a tool shell only what it runs, not the setup before it. */
function shownCommand(command: string): string {
    const flat = command.replace(/\s+/g, " ").trim();
    const ran = flat.includes("shell-snapshots") ? (flat.split(" eval ").at(-1) ?? flat) : flat;

    return ran.length > 200 ? `${ran.slice(0, 199)}…` : ran;
}

/**
 * Bind a restart to live cmux, the process table and the session input guard, on top of the close operations. A
 * session inside tmux is read and typed into through its own pane (`sessionTerminal`).
 */
export function liveSessionRestartIO(store: SessionStore): RestartIO {
    return {
        ...liveSessionCloseIO(store),
        async accountNamed(agent, requested) {
            const accounts = (await AiConfigStore.readOnly()).accounts();

            return pickSessionAccount({ agent: sessionAgent(agent), accounts, requested }).name;
        },
        liveAccount: async (subject) => liveAccountOnTty(subject.tty, subject.agent),
        async sessionTitle(subject) {
            const wanted = subject.surfaceId.toLowerCase();
            const surface = [...(await liveTree()).surfaces.values()].find(
                (entry) => entry.id?.toLowerCase() === wanted
            );

            return surface?.title ?? null;
        },
        async readPrompt(subject) {
            const prompt = harnessDriver(subject.agent).parts.prompt;

            if (!prompt.supported) {
                return { kind: "unread", reason: prompt.reason };
            }

            const screen = await sessionTerminal(subject).read(PROMPT_LINES);

            if (screen === null) {
                return { kind: "unread", reason: "the terminal could not be read" };
            }

            const read = prompt.read(screen);

            return read
                ? { kind: "read", text: read.text, pasteMark: prompt.pasteMark?.test(read.text) === true }
                : { kind: "unread", reason: "the screen shows no prompt" };
        },
        keepsDraft: (agent) => harnessDriver(agent).parts.prompt.supported,
        async clearDraft(subject) {
            const prompt = harnessDriver(subject.agent).parts.prompt;

            await sessionTerminal(subject).write({ keys: prompt.supported ? [...prompt.clearKeys] : [] });
        },
        typeDraft: (subject, text) => sessionTerminal(subject).write({ text }),
        async runningItems(subject) {
            const agent = agentProcessOnTty(subject.tty, subject.agent);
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
        async shellAfterQuit(subject) {
            const agent = agentProcessOnTty(subject.tty, subject.agent);

            return agent ? shellLeftAfterQuit(ancestry(agent.pid)) : null;
        },
        async launcherQuestion(subject) {
            const question = harnessDriver(subject.agent).parts.launch.quitQuestion;
            const screen = question ? await sessionTerminal(subject).read(QUESTION_LINES) : null;

            if (!question || screen === null) {
                return null;
            }

            // The last one the launcher printed: an answered question stays on the screen above the next one.
            const tail = screen.trimEnd().split("\n").slice(-QUESTION_LINES).join("\n");

            return question.shows.test(tail) ? question.decline : null;
        },
        async exitQuestion(subject) {
            const question = harnessDriver(subject.agent).parts.launch.exitQuestion;
            const screen = question ? await sessionTerminal(subject).read(QUESTION_LINES) : null;

            return question && screen !== null && question.shows.test(screen)
                ? { accept: question.accept, decline: question.decline, items: question.items(screen) }
                : null;
        },
        pressKey: (subject, key) => sessionTerminal(subject).write({ keys: [key] }),
        shellReady: async (subject) => shellReadyOnTty(subject.tty),
        agentPid: async (subject) => agentProcessOnTty(subject.tty, subject.agent)?.pid ?? null,
        runningSession: async (subject) => agentSessionOnTty(subject.tty, subject.agent),
        typeLine: (subject, line) => sessionTerminal(subject).write({ keys: [{ text: line }, "enter"] }),
        notePlannedQuit(subject) {
            const notedAt = notePlannedQuit(subject.agent, subject.sessionId);

            return () => cancelPlannedQuit(subject.agent, subject.sessionId, notedAt);
        },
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
