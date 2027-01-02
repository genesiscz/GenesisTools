import { buildQaDeepLink } from "@app/dev-dashboard/lib/qa-deep-link";
import { dispatchNotification } from "@genesiscz/utils/notifications";
import type { QaEntry } from "../types";
import { worktreeLabel } from "../worktree-label";
import { registerSink, type Sink } from "./registry-exports";

export async function formatNotification(e: QaEntry): Promise<{ title: string; message: string; open: string }> {
    const wt = worktreeLabel(e);
    return {
        // Same header shape as `tools question log`/`tail`: project · branch [tag].
        // The worktree goes last: a banner truncates the title, and project plus
        // branch are what must survive that truncation.
        title: `${e.project} · ${e.branch ?? "-"} [${e.tag}]${wt ? ` (worktree ${wt})` : ""}`,
        message: `❯ ${e.question}\n\n${e.answerMd}`,
        open: await buildQaDeepLink(e.id),
    };
}

export const notificationSink: Sink = {
    name: "notification",
    interrupts: true,
    // Telegram = cold `await import(@app/telegram-bot)` + HTTP; the 2s default
    // fan-out budget gets truncated by the CLI's process.exit(0) before the
    // send completes (system banner is fast, telegram isn't). Give it room.
    timeoutMs: 9000,
    isEnabled: (c) => c.sinks.notify,
    emit: async (entry, _config, options) => {
        const { title, message, open } = await formatNotification(entry);
        // dispatchNotification self-gates per channel via notificationsConfig.getChannels("question")
        // and isolates per-channel failures internally — it does NOT throw. Channel selection
        // (macOS banner / Telegram / webhook / TTS) is the user's `tools notify` config, not ours.
        // This deletes the entire bespoke Telegram sink: one delegate, all channels, zero dup config.
        await dispatchNotification({
            app: "question",
            title,
            message,
            open,
            ...(options?.actions !== undefined ? { actions: options.actions } : {}),
        });
    },
};

registerSink(notificationSink);
