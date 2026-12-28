import { agentBehindProcess } from "@genesiscz/utils/agent/identity";
import { logger } from "@genesiscz/utils/logger";
import { readExecutablePath } from "@genesiscz/utils/process/processes";

const { log } = logger.scoped("rpc");

/** The part of a hello that says who calls. A service keeps its other keys. */
export interface CallerHello {
    role: string;
    harness?: string;
    session?: string;
}

/** The main program of a macOS app, the Meetings window among them. */
const APP_EXECUTABLE = /\.app\/Contents\/MacOS\/[^/]+$/;

export interface VerifiedCallerReads {
    behind?: typeof agentBehindProcess;
    executable?: (pid: number) => string | null;
    /** The service's own process, whose calls are its own code. */
    self?: number;
}

/**
 * The hello with the agent the kernel shows behind the connection. A client names its own role and harness, so one
 * that says `cli` or `window` and no harness would pass as a person: the service reads the process at the other end of
 * the socket and its parents, and an agent found there is written into the hello, which every actor check reads.
 *
 * The window is an app that an agent's shell may have opened (`open` hands its environment on), so for the window
 * only its parents count. A program that clears its environment and leaves its parent still passes as a person; it
 * could write the library's files directly too, so this check finds an agent and does not lock out a hostile program.
 */
export function verifiedHello<H extends CallerHello>(
    hello: H,
    peerPid: number | null,
    reads: VerifiedCallerReads = {}
): H {
    if (hello.harness || peerPid === null || peerPid === (reads.self ?? process.pid)) {
        return hello;
    }

    const app = hello.role === "window" && APP_EXECUTABLE.test((reads.executable ?? readExecutablePath)(peerPid) ?? "");
    const agent = (reads.behind ?? agentBehindProcess)(peerPid, { environment: !app });

    if (!agent) {
        return hello;
    }

    log.info(
        { role: hello.role, pid: peerPid, harness: agent.harness, by: agent.by, shownBy: agent.pid },
        "a caller did not say that an agent runs it"
    );
    const session = hello.session ?? agent.sessionId;
    return { ...hello, harness: agent.harness, ...(session ? { session } : {}) };
}
