import { accountOfEnv } from "@genesiscz/utils/ai/account-env";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { sendToSession } from "@genesiscz/utils/ai/live-sessions/input";
import { notePlannedQuit } from "@genesiscz/utils/ai/live-sessions/planned-quit";
import { runCmux } from "@genesiscz/utils/cmux/lib/cli";
import { surfaceTargetArgs } from "@genesiscz/utils/cmux/lib/target";
import { writeSurfaceInput } from "@genesiscz/utils/cmux/surface-input";
import { logger } from "@genesiscz/utils/logger";
import { isAgentProcess } from "@genesiscz/utils/process/classify";
import { processesOnTty, readProcessEnvironment } from "@genesiscz/utils/process/processes";
import { pickSessionAccount, type SessionAgentId, sessionAgent } from "./session-agents";
import { type AdoptedSession, surfaceTarget } from "./session-close";
import { liveSessionCloseIO } from "./session-close-live";
import type { RestartIO } from "./session-restart";
import type { SessionStore } from "./session-store";

const { log } = logger.scoped("cmux-session");

/**
 * The question an agent's launcher shows in the tab after the agent quit, and the key that declines it. Only a harness
 * whose launcher asks one has a row: `tools claude run` asks to switch accounts when the account is nearly out of
 * quota (`offerAccountSwitch`), and its account picker follows a yes.
 */
const LAUNCHER_QUESTIONS: Partial<Record<SessionAgentId, { shows: RegExp; decline: string }>> = {
    claude: {
        shows: /Do you want to switch to another account\?[^\n]*\n[^\n]*Yes \/ [●○] No|Launch Claude Code as which account\?/,
        decline: "escape",
    },
};

/** How many lines of the tab the question is looked for in: it is the last thing the launcher printed. */
const QUESTION_LINES = 30;

async function typeInto(subject: AdoptedSession, keys: Parameters<typeof writeSurfaceInput>[0]["keys"]): Promise<void> {
    const wrote = await writeSurfaceInput({ where: surfaceTargetArgs(surfaceTarget(subject)), keys });

    if (!wrote.ok) {
        throw new Error(wrote.detail);
    }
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
            if (!subject.tty) {
                return null;
            }

            const agent = processesOnTty(subject.tty).find(
                (entry) => entry.command !== null && !entry.zombie && isAgentProcess(entry.command, subject.agent)
            );
            const env = agent ? readProcessEnvironment(agent.pid) : null;

            return env ? accountOfEnv(env, subject.agent).account : null;
        },
        async launcherQuestion(subject) {
            const question = LAUNCHER_QUESTIONS[subject.agent];

            if (!question) {
                return null;
            }

            const screen = await runCmux([
                "read-screen",
                ...surfaceTargetArgs(surfaceTarget(subject)),
                "--lines",
                String(QUESTION_LINES),
            ]);

            if (screen.code !== 0) {
                log.debug(
                    { surface: subject.surface, stderr: screen.stderr.trim() },
                    "the tab could not be read for a launcher question"
                );
                return null;
            }

            // The last one the launcher printed: an answered question stays on the screen above the next one.
            const tail = screen.stdout.trimEnd().split("\n").slice(-QUESTION_LINES).join("\n");

            return question.shows.test(tail) ? question.decline : null;
        },
        pressKey: (subject, key) => typeInto(subject, [key]),
        typeLine: (subject, line) => typeInto(subject, [{ text: line }, "enter"]),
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
