import { resolveTmuxBin } from "@genesiscz/utils/tmux/bin";
import { runTmux } from "@genesiscz/utils/tmux/sessions";

/** How long one `tmux capture-pane` may take: a running server answers in milliseconds, a wedged one never. */
export const TMUX_CAPTURE_TIMEOUT_MS = 5_000;

export type TmuxPaneCapture = { ok: true; text: string } | { ok: false; detail: string };

/**
 * The last `lines` lines a tmux pane shows, as plain text: its screen, with its scrollback above when the screen holds
 * fewer. The empty rows below the last line with text are left out, so a tall pane with a short prompt at its top
 * still gives that prompt.
 */
export async function captureTmuxPane(
    target: string,
    options: { lines: number; timeoutMs?: number }
): Promise<TmuxPaneCapture> {
    const lines = Math.max(1, Math.floor(options.lines));
    const timeoutMs = options.timeoutMs ?? TMUX_CAPTURE_TIMEOUT_MS;
    const result = await runTmux([resolveTmuxBin(), "capture-pane", "-p", "-t", target, "-S", `-${lines}`], {
        timeoutMs,
    });

    if (result.exitCode !== 0) {
        // null is the parent's timeout; 124 is the child watchdog's exit at its deadline.
        const timedOut = result.exitCode === null || result.exitCode === 124;

        return {
            ok: false,
            detail: timedOut
                ? `tmux capture-pane of ${target} did not answer within ${timeoutMs / 1000} s`
                : `tmux capture-pane of ${target} failed (${result.exitCode}): ${result.stderr?.trim() || "no detail"}`,
        };
    }

    const rows = result.stdout.split("\n");

    while (rows.length > 0 && rows[rows.length - 1].trim() === "") {
        rows.pop();
    }

    return { ok: true, text: rows.slice(-lines).join("\n") };
}
