import type { CmuxRunResult } from "@genesiscz/utils/cmux/lib/cli";
import { runCmux } from "@genesiscz/utils/cmux/lib/cli";
import { surfaceTargetArgs } from "@genesiscz/utils/cmux/lib/target";
import { type SurfaceKeyPress, writeSurfaceInput } from "@genesiscz/utils/cmux/surface-input";
import { logger } from "@genesiscz/utils/logger";
import { captureTmuxPane, type TmuxPaneCapture } from "@genesiscz/utils/tmux/capture-pane";
import { type TmuxSendKeysResult, tmuxSendKeys } from "@genesiscz/utils/tmux/send-keys";
import { listTmuxPanes, type TmuxListing, type TmuxPaneInfo } from "@genesiscz/utils/tmux/sessions";
import {
    type AdoptedSession,
    surfaceTarget,
    tmuxExitTarget,
    tmuxGenerationProblem,
    tmuxPaneProblem,
} from "./session-close";

const { log } = logger.scoped("cmux-session");

/** The terminal an adopted session's agent runs in: what it shows, and its input. */
export interface SessionTerminal {
    /** Its last `lines` lines; null when it cannot be read, or it is no longer the agent's terminal. */
    read(lines: number): Promise<string | null>;
    /**
     * Pastes `text`, then presses each key in order (`enter`, `escape`, `ctrl+c`, or `{ text }` typed as it is).
     * Throws when a step is refused or fails, or the terminal is no longer the agent's; then nothing after it is pressed.
     */
    write(input: { text?: string; keys?: readonly SurfaceKeyPress[] }): Promise<void>;
}

/** What the terminals read and type through: live cmux and tmux, or a test's fakes. */
export interface SessionTerminalDeps {
    runCmux(args: string[]): Promise<CmuxRunResult>;
    tmuxPanes(session: string): Promise<TmuxListing<TmuxPaneInfo>>;
    tmuxCapture(target: string, lines: number): Promise<TmuxPaneCapture>;
    tmuxSend(target: string, keys: readonly string[]): Promise<TmuxSendKeysResult>;
    sleep(ms: number): Promise<void>;
}

const LIVE_DEPS: SessionTerminalDeps = {
    runCmux: (args) => runCmux(args),
    tmuxPanes: (session) => listTmuxPanes(session),
    tmuxCapture: (target, lines) => captureTmuxPane(target, { lines }),
    tmuxSend: (target, keys) => tmuxSendKeys(target, keys),
    sleep: (ms) => Bun.sleep(ms),
};

/** Text and a key that reach a TUI together read as one paste, which it does not submit: the key waits this long. */
const TMUX_KEY_AFTER_TEXT_MS = 300;

/** tmux's names of the keys `cmux send-key` takes by these names; `ctrl+<letter>` and `ctrl-<letter>` map on their own. */
const TMUX_KEY_NAMES: Readonly<Record<string, string>> = {
    enter: "Enter",
    return: "Enter",
    escape: "Escape",
    esc: "Escape",
    tab: "Tab",
    backspace: "BSpace",
    space: "Space",
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
};

/** The tmux name of a key named the way `cmux send-key` takes it: `enter` is `Enter`, `ctrl+c` and `ctrl-c` are `C-c`. */
export function tmuxKeyName(key: string): string {
    const name = key.trim().toLowerCase();
    const ctrl = /^ctrl[+-]([a-z])$/.exec(name);

    if (ctrl) {
        return `C-${ctrl[1]}`;
    }

    const named = TMUX_KEY_NAMES[name];

    if (!named) {
        throw new Error(`the key "${key}" has no tmux name, so nothing was typed`);
    }

    return named;
}

/** A session in a cmux surface: `cmux read-screen`, and the surface input with cmux's own draft and dialog guards. */
function cmuxSurfaceTerminal(subject: AdoptedSession, deps: SessionTerminalDeps): SessionTerminal {
    const where = surfaceTargetArgs(surfaceTarget(subject));

    return {
        async read(lines) {
            const screen = await deps.runCmux(["read-screen", ...where, "--lines", String(lines)]);

            if (screen.code !== 0) {
                log.debug({ surface: subject.surface, stderr: screen.stderr.trim() }, "the tab could not be read");
                return null;
            }

            return screen.stdout;
        },
        async write(input) {
            const wrote = await writeSurfaceInput({ where, ...input, run: deps.runCmux });

            if (!wrote.ok) {
                throw new Error(wrote.detail);
            }
        },
    };
}

/**
 * A session inside tmux: its own pane, read with `capture-pane` and typed into with `send-keys`. The surface only
 * shows the tmux client, which may show another pane by now. Before each read and each write the pane must still be
 * the one adoption saw: in the same tmux session (not a newer one with its name), on the same tty.
 */
function tmuxPaneTerminal(subject: AdoptedSession, deps: SessionTerminalDeps): SessionTerminal {
    const target = tmuxExitTarget(subject) ?? `=${subject.tmuxSession}:`;
    const notTheAgents = async (): Promise<string | null> => {
        const io = { tmuxPanes: deps.tmuxPanes };
        const problem = (await tmuxGenerationProblem(subject, io)) ?? (await tmuxPaneProblem(subject, io));

        return problem?.note ?? null;
    };

    return {
        async read(lines) {
            const problem = await notTheAgents();

            if (problem) {
                log.debug({ surface: subject.surface, pane: target, problem }, "the tmux pane is not read");
                return null;
            }

            const captured = await deps.tmuxCapture(target, lines);

            if (!captured.ok) {
                log.debug(
                    { surface: subject.surface, pane: target, detail: captured.detail },
                    "the tmux pane could not be read"
                );
                return null;
            }

            return captured.text;
        },
        async write(input) {
            const presses: SurfaceKeyPress[] = [
                ...(input.text === undefined ? [] : [{ text: input.text }]),
                ...(input.keys ?? []),
            ];
            // Every key is named before anything is typed: a key tmux has no name for stops the write at its start.
            const steps = presses.map((press) =>
                typeof press === "string"
                    ? { keys: [tmuxKeyName(press)], text: false }
                    : { keys: ["-l", "--", press.text], text: true }
            );
            const problem = await notTheAgents();

            if (problem) {
                throw new Error(problem);
            }

            for (const [index, step] of steps.entries()) {
                if (index > 0 && steps[index - 1].text) {
                    await deps.sleep(TMUX_KEY_AFTER_TEXT_MS);
                }

                const sent = await deps.tmuxSend(target, step.keys);

                if (!sent.ok) {
                    throw new Error(index > 0 ? `${sent.detail}. An earlier press went in.` : sent.detail);
                }
            }
        },
    };
}

type TerminalKind = "cmux-surface" | "tmux-pane";

const TERMINALS: Record<TerminalKind, (subject: AdoptedSession, deps: SessionTerminalDeps) => SessionTerminal> = {
    "cmux-surface": cmuxSurfaceTerminal,
    "tmux-pane": tmuxPaneTerminal,
};

/** The terminal the session's agent runs in: its tmux pane when it runs inside tmux, else its cmux surface. */
export function sessionTerminal(subject: AdoptedSession, deps: SessionTerminalDeps = LIVE_DEPS): SessionTerminal {
    return TERMINALS[subject.tmuxSession ? "tmux-pane" : "cmux-surface"](subject, deps);
}
