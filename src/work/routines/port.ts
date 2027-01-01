/** The routines of this Mac, as the store reaches them: the file, the targets, the calendar and the daemon task. */
import { appendToVault } from "@app/hub/lib/vault/index";
// lint-rules-ignore: a routine posts through the question tool's inbox message, the one door to the widget inbox
import { sendInboxMessage } from "@app/question/lib/message";
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { isTaskRegistered, registerTask, unregisterTask } from "@genesiscz/utils/daemon/register";
import { logger } from "@genesiscz/utils/logger";
import { appleCalendarEntries } from "@genesiscz/utils/meetings/calendar";
import { dispatchNotificationReport } from "@genesiscz/utils/notifications/dispatch";
import type { ChannelName } from "@genesiscz/utils/notifications/types";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { integrationsDocument } from "@genesiscz/utils/work/integrations/settings";
import type { RoutinePort } from "@genesiscz/utils/work/routines/doors";
import type { DeliveryTable, MeetingsRead, Told } from "@genesiscz/utils/work/routines/run";
import type { TriggerTask } from "@genesiscz/utils/work/triggers/types";
import { LOCAL_STORE } from "../lib/stores";

export const ROUTINES_TASK_NAME = "work-routines";
const APP = "work-routines";

/** A `tools` command, so the task runs through the app and the calendar grant belongs to the app, never to bun. */
const TASK: TriggerTask = {
    task: ROUTINES_TASK_NAME,
    every: "every 5 minutes",
    command: toolCommand("work routines-run", "--store", LOCAL_STORE),
};

/** A channel that is off or refuses did not tell anybody, so it is an error here. */
export const channel =
    (name: ChannelName, sandboxed = sandboxInstalled) =>
    async ({ title, plain }: Told): Promise<void> => {
        // The home is a copy, and the screen and the speaker are the person's own.
        if (sandboxed()) {
            throw new Error("this is a sandbox home, so nothing is shown or said on this Mac");
        }

        const { sent } = await dispatchNotificationReport({ app: APP, title, message: plain, only: [name] });

        if (!sent.includes(name)) {
            throw new Error("the channel is off, or it refused the message (tools notify)");
        }
    };

const DELIVER: DeliveryTable = {
    async inbox({ title, markdown }) {
        await sendInboxMessage({ interrupt: false, text: markdown, title, agentLabel: "work", source: "cli" });
    },
    async note({ title, markdown }) {
        await appendToVault({ text: `## ${title}\n\n${markdown}` });
    },
    system: channel("system"),
    phone: channel("phone"),
    telegram: channel("telegram"),
    say: channel("say"),
};

async function meetings(from: Date, to: Date): Promise<MeetingsRead> {
    const read = await appleCalendarEntries({ from, to });

    if (!read.ok) {
        return { ok: false, reason: read.reason, fix: read.fix ?? null };
    }

    const found = read.entries.map(({ entryId, title, start, conferenceUrl }) => ({
        id: entryId,
        title,
        start: new Date(start),
        link: conferenceUrl ?? null,
    }));
    return { ok: true, meetings: found.sort((a, b) => a.start.getTime() - b.start.getTime()) };
}

/** The Work screen of the app; null when a click would open nothing on this Mac. */
function link(ref: string): string | null {
    return routerLink({
        preset: "genesis-hub",
        action: "open",
        data: { work: ref },
        render: ({ link: url }) => url,
        fallback: () => null,
    }).result;
}

export function routinePort(): RoutinePort {
    return {
        document: () => integrationsDocument(),
        deliver: DELIVER,
        meetings,
        link,
        async scheduled() {
            try {
                return await isTaskRegistered(ROUTINES_TASK_NAME);
            } catch (error) {
                logger.warn({ error, task: ROUTINES_TASK_NAME }, "the daemon config could not be read");
                return null;
            }
        },
        async install({ dryRun }) {
            if (!dryRun) {
                await registerTask({
                    name: TASK.task,
                    command: TASK.command,
                    every: TASK.every,
                    priority: "low",
                    retries: 0,
                    timeoutMs: 60_000,
                    notify: false,
                    overwrite: true,
                    description: "Tell the routines of the work store that are due",
                });
            }

            return TASK;
        },
        async uninstall({ dryRun }) {
            // A Mac without the task keeps its daemon config as it is: no write at all.
            const removed =
                !dryRun && (await isTaskRegistered(ROUTINES_TASK_NAME)) && (await unregisterTask(ROUTINES_TASK_NAME));
            return { task: ROUTINES_TASK_NAME, removed };
        },
    };
}
