import { dialogKeysOf, optionIndexOf } from "@genesiscz/utils/agents/dialogs/keys";
import { parseScreenDialog, type ScreenDialog } from "@genesiscz/utils/agents/dialogs/screen";
import { claudeRegistryDialog } from "@genesiscz/utils/agents/dialogs/session";
import type { OpenDialog } from "@genesiscz/utils/agents/dialogs/types";
import { sendToSession } from "@genesiscz/utils/ai/live-sessions/input";
import { type ClaudeLiveSession, listClaudeSessionInventory } from "@genesiscz/utils/claude/peer-message";
import { execTool } from "@genesiscz/utils/cli";
import { runCmux } from "@genesiscz/utils/cmux/lib/cli";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "ai:sessions-watch" });

/** One read of Claude Code's session registry serves every session of a tick (it can ask `ps` for live pids). */
const INVENTORY_TTL_MS = 3_000;
/** How long the registry must say idle before a turn that never ended counts as cut off. */
const IDLE_SETTLE_MS = 15_000;
let inventory: { at: number; sessions: ClaudeLiveSession[] } | undefined;

function claudeInventory(now: number): ClaudeLiveSession[] {
    if (!inventory || now - inventory.at > INVENTORY_TTL_MS) {
        inventory = { at: now, sessions: listClaudeSessionInventory() };
    }

    return inventory.sessions;
}

/**
 * True when Claude Code's registry says the session sits idle at its prompt: a turn the transcript still shows as
 * running was cut off (Esc, an API error, a usage limit) and nothing runs. Null when the registry does not know.
 */
export function registryIdle(sessionId: string, now: number): boolean | null {
    try {
        const entry = claudeInventory(now).find((session) => session.sessionId === sessionId);
        if (!entry) {
            return null;
        }

        // Between a turn's last record and the next prompt the registry is briefly idle; only a settled idle counts.
        const settled = entry.updatedAt === undefined || now - entry.updatedAt >= IDLE_SETTLE_MS;
        return entry.status === "idle" && settled;
    } catch (err) {
        log.debug({ err, sessionId }, "Claude session registry unreadable; no idle signal");
        return null;
    }
}

/**
 * The dialog a Claude session waits on right now, from Claude Code's own registry (`waitingFor: "permission prompt"`
 * or `"input needed"`): the one signal that sees a permission prompt, which the transcript shows only as a tool call
 * with no result (it reads as "stalled"). Null for a session that waits on nothing, and for a Codex or Grok session,
 * which this registry never lists.
 */
export function registryDialog(sessionId: string, now: number): OpenDialog | null {
    try {
        return claudeRegistryDialog(sessionId, () => claudeInventory(now));
    } catch (err) {
        log.debug({ err, sessionId }, "Claude session registry unreadable; no dialog signal");
        return null;
    }
}

/**
 * The dialog on the session's terminal screen, read through its cmux pane (`tools claude cmux read`): the title, the
 * question and every option, as Martin sees them. Null when the session has no cmux pane or the screen shows none.
 * The check right before a key reads the target surface itself instead (`surfaceDialog`).
 */
export async function screenDialog(sessionId: string): Promise<ScreenDialog | null> {
    const read = await execTool(["claude", "cmux", "read", sessionId, "--lines", "80"], { timeout: 15_000 });

    if (!read.success) {
        log.debug({ sessionId, stderr: read.stderr.slice(0, 300) }, "no cmux pane to read the dialog from");
        return null;
    }

    return parseScreenDialog(read.stdout);
}

/** The dialog on one cmux surface, read by its UUID; null when it cannot be read or shows none. */
async function surfaceDialog(surfaceId: string): Promise<ScreenDialog | null> {
    const read = await runCmux(["read-screen", "--surface", surfaceId, "--lines", "80"], { timeoutMs: 5_000 });

    if (read.code !== 0) {
        log.debug({ surfaceId, stderr: read.stderr.slice(0, 300) }, "the surface could not be read before the key");
        return null;
    }

    return parseScreenDialog(read.stdout);
}

export type ScreenAnswerOutcome =
    | { kind: "pressed"; option: number; label: string; dialog: ScreenDialog; after: ScreenDialog | null }
    | { kind: "refused"; reason: string; dialog: ScreenDialog | null };

/**
 * Press one option of the dialog on a Claude session's screen, the way `tools claude cmux send --option` presses a
 * recorded question (the option's digit). It presses only while Claude Code's registry says a dialog is open, the
 * screen shows one, and its fingerprint is `expected`: a dialog that changed since it was shown gets no key. The
 * input transport reads the screen once more right before the key goes out (`expect`), after its own guards, so a
 * dialog answered or replaced at the terminal in the meantime is refused there. The screen is read again afterwards,
 * so the caller sees whether the dialog went away.
 */
export async function answerScreenDialog({
    sessionId,
    option,
    expected,
}: {
    sessionId: string;
    option: string;
    expected: string;
}): Promise<ScreenAnswerOutcome> {
    // A fresh registry read: the press must not ride a dialog that closed in the last seconds.
    inventory = undefined;
    if (!registryDialog(sessionId, Date.now())) {
        return { kind: "refused", reason: "Claude Code's registry shows no open dialog in this session", dialog: null };
    }

    const dialog = await screenDialog(sessionId);
    if (!dialog) {
        return {
            kind: "refused",
            reason: "the session's screen shows no dialog (or it has no cmux pane)",
            dialog: null,
        };
    }

    if (dialog.fingerprint !== expected) {
        return {
            kind: "refused",
            reason: `the dialog changed (now ${dialog.fingerprint}); nothing was pressed`,
            dialog,
        };
    }

    const index = optionIndexOf(option);
    if (index === null || index >= dialog.options.length) {
        return {
            kind: "refused",
            reason: `option "${option}" is not in the dialog (1 to ${dialog.options.length})`,
            dialog,
        };
    }

    const keys = dialogKeysOf("claude");
    if (!keys.supported) {
        return { kind: "refused", reason: keys.reason, dialog };
    }

    const presses = keys.select(index).map((press) => ("key" in press ? press.key : { text: press.text }));
    const pressed = await sendToSession({
        sessionId,
        keys: presses,
        force: true,
        provider: "claude",
        expect: async ({ surfaceId }) => {
            // One direct cmux read of the surface the key goes to: `screenDialog` starts a whole process, and the
            // dialog could change while it does.
            const now = await surfaceDialog(surfaceId);
            return now?.fingerprint === expected
                ? { ok: true }
                : { ok: false, reason: `the dialog changed (now ${now?.fingerprint ?? "none"}); nothing was pressed` };
        },
    });
    if (!pressed.delivered) {
        return { kind: "refused", reason: `the key did not reach the session: ${pressed.reason}`, dialog };
    }

    log.info({ sessionId, option: index + 1, fingerprint: dialog.fingerprint }, "screen dialog option pressed");
    await Bun.sleep(1_200);
    return {
        kind: "pressed",
        option: index + 1,
        label: dialog.options[index] ?? "",
        dialog,
        after: await screenDialog(sessionId),
    };
}
