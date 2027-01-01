/** The routines of this Mac, as the store reaches them: the file, the targets, the calendar and the daemon task. */
import { appendToVault } from "@app/hub/lib/vault/index";
// lint-rules-ignore: a routine posts through the question tool's inbox message, the one door to the widget inbox
import { sendInboxMessage } from "@app/question/lib/message";
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { isHttpBrokenStatus, isHttpServingStatus } from "@genesiscz/utils/DashboardApp/readiness";
import { isTaskRegistered, registerTask, unregisterTask } from "@genesiscz/utils/daemon/register";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { appleCalendarEntries } from "@genesiscz/utils/meetings/calendar";
import type { CalendarLookup } from "@genesiscz/utils/meetings/calendar-entry";
import { dispatchNotificationReport } from "@genesiscz/utils/notifications/dispatch";
import type { ChannelName } from "@genesiscz/utils/notifications/types";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { integrationsDocument } from "@genesiscz/utils/work/integrations/settings";
import type { RoutinePort } from "@genesiscz/utils/work/routines/doors";
import type { DeliveryTable, MeetingsRead, Told } from "@genesiscz/utils/work/routines/run";
import type { TriggerTask } from "@genesiscz/utils/work/triggers/types";
import type { BusyReader } from "@genesiscz/utils/work/week/doors";
import { z } from "zod";
import { LOCAL_STORE } from "../lib/stores";

export const ROUTINES_TASK_NAME = "work-routines";
const APP = "work-routines";
const fixtureSchema = z.array(
    z.object({ start: z.string(), end: z.string(), calendar: z.string(), title: z.string() })
);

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

/** A sandbox home is a copy of a store, so it reads an invented calendar from this file and never the person's own. */
const FIXTURE = () => genesisToolsDir("work", "calendar-fixture.json");

async function calendarEntries(range: { from: Date; to: Date }): Promise<CalendarLookup> {
    if (!sandboxInstalled()) {
        return appleCalendarEntries(range);
    }

    const file = Bun.file(FIXTURE());

    if (!(await file.exists())) {
        return {
            ok: false,
            from: "apple-calendar",
            reason: "This is a sandbox home, so the calendar of this Mac is not read",
            fix: `Put invented events into ${FIXTURE()}`,
        };
    }

    const parsed = fixtureSchema.parse(await file.json());
    return {
        ok: true,
        from: "apple-calendar",
        entries: parsed
            .map((event, index) => ({
                from: "apple-calendar" as const,
                entryId: `fixture-${index}`,
                calendar: event.calendar,
                title: event.title,
                start: new Date(event.start).toISOString(),
                end: new Date(event.end).toISOString(),
                people: [],
            }))
            // As the calendar of the Mac answers: what overlaps the range, also what began before it.
            .filter((event) => new Date(event.start) < range.to && new Date(event.end) > range.from),
    };
}

async function busy(from: Date, to: Date): ReturnType<BusyReader> {
    const read = await calendarEntries({ from, to });

    return read.ok
        ? {
              ok: true,
              events: read.entries.map(({ start, end, calendar }) => ({ start, end, calendar: calendar ?? "" })),
          }
        : { ok: false, reason: read.reason, fix: read.fix ?? null };
}

/** The longest wait for the work web to answer; a dashboard that is off refuses at once. */
const PAGE_PROBE_MS = 1500;

/** A page of the work web of this Mac, or null while its dashboard does not serve. */
async function page(name: "week"): Promise<string | null> {
    const url = `http://127.0.0.1:${resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port)}/${name}`;

    try {
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(PAGE_PROBE_MS) });
        await response.body?.cancel();
        return isHttpServingStatus(response.status) && !isHttpBrokenStatus(response.status) ? url : null;
    } catch (error) {
        logger.debug({ error, url }, "the work web does not answer");
        return null;
    }
}

async function meetings(from: Date, to: Date): Promise<MeetingsRead> {
    const read = await calendarEntries({ from, to });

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
        page,
        busy,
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
