/** The inbox side of the notifier: a line at the level `inbox` or `banner` becomes one widget inbox message. */
// lint-rules-ignore: the notifier's port posts through the question tool's inbox message, the one door to the widget inbox
import { sendInboxMessage } from "@app/question/lib/message";
import { logger } from "@genesiscz/utils/logger";
import type { NotificationAction } from "@genesiscz/utils/macos/notifications";
import { shellCommandLine } from "@genesiscz/utils/shell/quote";
import type { NotifyLine } from "@genesiscz/utils/work/notify";
import { localMinute } from "@genesiscz/utils/work/snooze";

const log = logger.child({ component: "work:notify" });

/** The hour an item comes back that is put away from its banner. */
const SNOOZE_HOUR = 9;

/** The buttons of a banner about one item. The day stands in the label, because a banner can stay for days. */
export function bannerActions({ item, source }: Pick<NotifyLine, "item" | "source">, now = new Date()) {
    const back = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SNOOZE_HOUR);
    const until = localMinute(back);
    const day = back.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
    const actions: NotificationAction[] = [
        {
            id: "snooze",
            title: `Snooze until ${day}, ${until.slice(-5)}`,
            execute: shellCommandLine(["tools", "work", "snooze", item, "--until", until, "--store", "local"]),
        },
    ];
    return source === undefined
        ? actions
        : [{ id: "open-source", title: `Open in ${source.label}`, open: source.link }, ...actions];
}

export async function inboxLine(line: NotifyLine): Promise<void> {
    const banner = line.level === "banner";
    // `inbox` stores the unread card quietly; `banner` also raises the notification and its sound.
    const result = await sendInboxMessage({
        interrupt: banner,
        text:
            line.source === undefined
                ? line.text
                : `${line.text}\n\n[Open in ${line.source.label}](<${line.source.link}>)`,
        title: line.title,
        ...(line.sessionId !== null ? { sessionHint: line.sessionId } : {}),
        ...(banner && line.action !== "held-many" ? { actions: bannerActions(line) } : {}),
        agentLabel: "work",
        source: "cli",
    });
    log.info({ item: line.item, action: line.action, level: line.level, message: result.id }, "work notify line sent");
}
