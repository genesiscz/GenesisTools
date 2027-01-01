import { createInterface } from "node:readline/promises";
import { env } from "@genesiscz/utils/env";
import type { ActionContext, Pass } from "@genesiscz/utils/genesis-tools/actions/define";
import { callRunningService } from "@genesiscz/utils/genesis-tools/service/clients";
import {
    genesisToolsRequestOpenCommand,
    genesisToolsWaitingRequestsCommand,
} from "@genesiscz/utils/genesis-tools/tools/system";
import { logger, out } from "@genesiscz/utils/logger";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { personConfigSchema } from "./deliveries";
import {
    NOTICE_QUEUED_VIA,
    noticeQueuedSchema,
    type PersonRequest,
    REQUEST_GROUP_NOTICE_ID,
    type RequestGroupNotice,
    type RequestOutcome,
    requestOutcomeSchema,
    requestPlainText,
    requestWindowDeadline,
    rowsCoveredWithoutTicks,
} from "./request";
import { DIALOG_SYSTEM, dialogEnvironment, PERSON_DIALOGS } from "./system-dialog";

export type RequestContext = ActionContext<PersonRequest, Record<string, unknown>>;

/**
 * A question's window follows the person's focus setting, unless the caller said (a click on a notification). Read in
 * the `person` area, so a question that another area asks follows it too.
 */
export function withFocusChoice(request: PersonRequest, areaConfig: Record<string, unknown>): PersonRequest {
    return { ...request, takesFocus: request.takesFocus ?? personConfigSchema.parse(areaConfig).dialog.takesFocus };
}

/** How the second way, a process of the app for one window, starts it: behind, when the window must not take focus. */
export function appProcessRequest(request: PersonRequest, areaConfig: Record<string, unknown>) {
    const chosen = withFocusChoice(request, areaConfig);
    return { request: chosen, background: chosen.takesFocus === false };
}

export async function presentInApp(ctx: RequestContext): Promise<RequestOutcome | Pass> {
    refuseHostEffectInTest("request.present", "Inject a request surface in tests.");
    const { windowSeconds, callTimeoutMs } = requestWindowDeadline(ctx.timeoutMs, ctx.args.deadlineSeconds);
    const { request, background } = appProcessRequest(ctx.args, ctx.areaConfig);
    const reply = await ctx.app.rpc(
        "request.present",
        { ...request, deadlineSeconds: windowSeconds },
        { timeoutMs: callTimeoutMs, background }
    );
    return reply.ok
        ? { ...requestOutcomeSchema.parse(reply.result), via: "app-window", method: "click" as const }
        : reply.error.code === "timeout"
          ? { id: ctx.args.id, status: "pending", reason: "The request window has not answered yet." }
          : ctx.pass(`${reply.error.code}: ${reply.error.message}`);
}

export async function presentInSystemDialog(ctx: RequestContext): Promise<RequestOutcome | Pass> {
    refuseHostEffectInTest("request system dialog", "Inject a request surface in tests.");
    const dialog = PERSON_DIALOGS[ctx.facts.platform()];
    // The dialog has no rows and no extra buttons: the fields and the actions become lines of its text.
    const text = { title: ctx.args.title, body: requestPlainText(ctx.args) };
    const argv = dialog?.command(text, DIALOG_SYSTEM);
    if (!dialog || !argv) {
        return ctx.pass("No trusted system dialog program is installed.");
    }
    const timeout = Math.max(1, Math.min(ctx.timeoutMs, (ctx.args.deadlineSeconds ?? ctx.timeoutMs / 1000) * 1000));
    const input = dialog.input?.(text);
    const proc = Bun.spawn(argv, {
        env: dialogEnvironment(dialog.searchPath),
        stdin: input === undefined ? "ignore" : Buffer.from(input, "utf8"),
        stdout: "pipe",
        stderr: "pipe",
        timeout,
    });
    const [, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    // `exited` resolves 143 for a process the timeout killed; `exitCode` stays null for it, so a deadline reads as one.
    const answer = dialog.answer({ exitCode: proc.exitCode, stdout, stderr });
    if (answer === "gave-up") {
        return {
            id: ctx.args.id,
            status: "pending",
            reason: "The system dialog was not answered before its deadline.",
        };
    }
    if (answer === "failed") {
        return ctx.pass(`System dialog failed: ${stderr.trim() || `exit ${proc.exitCode}`}`);
    }
    const picked = answer === "approved" ? rowsCoveredWithoutTicks(ctx.args) : undefined;
    return {
        id: ctx.args.id,
        status: answer === "approved" ? "done" : "declined",
        reason: null,
        via: "system-dialog",
        method: "click",
        ...(picked ? { picked } : {}),
    };
}

export async function presentInTerminal(ctx: RequestContext): Promise<RequestOutcome> {
    refuseHostEffectInTest("request terminal", "Inject a request surface in tests.");
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    const signal = AbortSignal.timeout(
        Math.max(1, Math.min(ctx.timeoutMs, (ctx.args.deadlineSeconds ?? ctx.timeoutMs / 1000) * 1000))
    );
    out.log.info(`${ctx.args.title}\n${requestPlainText(ctx.args)}`);
    try {
        const answer = await terminal.question("Acknowledge? [y/N] ", { signal });
        const accepted = /^y(?:es)?$/i.test(answer.trim());
        const picked = accepted ? rowsCoveredWithoutTicks(ctx.args) : undefined;
        return {
            id: ctx.args.id,
            status: accepted ? "done" : "declined",
            reason: null,
            via: "terminal",
            method: "terminal",
            ...(picked ? { picked } : {}),
        };
    } catch (error) {
        if (!signal.aborted) {
            throw error;
        }
        return { id: ctx.args.id, status: "pending", reason: "The terminal wait reached its deadline." };
    } finally {
        terminal.close();
    }
}

/**
 * Hands a request's first banner to the GenesisTools service, which shows the requests that come together (an agent
 * batch of 16 meeting notices) as one banner. A caller's run inside the service queues it there; the service's own runs
 * have no queue and post. With no service running, or one that does not take it, the banner posts here.
 */
async function queuedInService(ctx: RequestContext): Promise<boolean> {
    if (ctx.service) {
        return ctx.service.queueNotice?.(ctx.args.id) ?? false;
    }

    try {
        const call = await callRunningService("requests.notice", { id: ctx.args.id }, Math.min(ctx.timeoutMs, 5_000));
        return call.called && noticeQueuedSchema.parse(call.value).queued;
    } catch (error) {
        // An older service without requests.notice, or one that did not answer in time.
        logger.debug({ error, id: ctx.args.id }, "The GenesisTools service did not take a first notification");
        return false;
    }
}

export async function notifyRequest(ctx: RequestContext): Promise<RequestOutcome | Pass> {
    refuseHostEffectInTest("request notification", "Inject a notification sender in tests.");
    const notification = personConfigSchema.parse(ctx.areaConfig).notification;
    if (notification.grouping === "grouped" && (await queuedInService(ctx))) {
        return {
            id: ctx.args.id,
            status: "pending",
            reason: "The GenesisTools service shows this notification with the requests that come with it.",
            via: NOTICE_QUEUED_VIA,
        };
    }

    const reply = await ctx.app.rpc(
        "notify.post",
        {
            id: ctx.args.id,
            title: ctx.args.title,
            message: ctx.args.reason,
            sound: notification.sound,
            execute: genesisToolsRequestOpenCommand(ctx.args.id),
            genesisHome: env.tools.getHome(),
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10_000) }
    );
    return reply.ok
        ? { id: ctx.args.id, status: "pending", reason: "The notification opens this request when clicked." }
        : ctx.pass(`${reply.error.code}: ${reply.error.message}`);
}

/**
 * One banner for several waiting requests, under one id so a newer group banner replaces it; a click opens the list.
 * It stands for those requests, so their own banners leave Notification Center (a burst's first request showed alone).
 */
export async function notifyRequestGroup(
    ctx: ActionContext<RequestGroupNotice, Record<string, unknown>>
): Promise<{ id: string } | Pass> {
    refuseHostEffectInTest("request group notification", "Inject a notification sender in tests.");
    const reply = await ctx.app.rpc(
        "notify.post",
        {
            id: REQUEST_GROUP_NOTICE_ID,
            title: ctx.args.title,
            message: ctx.args.message,
            sound: personConfigSchema.parse(ctx.areaConfig).notification.sound,
            execute: genesisToolsWaitingRequestsCommand(),
            genesisHome: env.tools.getHome(),
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10_000) }
    );
    if (!reply.ok) {
        return ctx.pass(`${reply.error.code}: ${reply.error.message}`);
    }

    // A request may carry the group banner's own id; removing it would take away the banner just posted.
    const removed = await ctx.app.rpc(
        "notify.remove",
        { ids: ctx.args.ids.filter((id) => id !== REQUEST_GROUP_NOTICE_ID) },
        { timeoutMs: Math.min(ctx.timeoutMs, 10_000) }
    );
    if (!removed.ok) {
        logger.debug({ error: removed.error }, "The requests' own banners stay beside their group banner");
    }

    return { id: REQUEST_GROUP_NOTICE_ID };
}

export async function notifyViaChannels(ctx: RequestContext): Promise<RequestOutcome | Pass> {
    refuseHostEffectInTest("request notification channels", "Inject notification channels in tests.");
    const { dispatchNotificationReport, notificationsConfig, CHANNEL_NAMES } = await import(
        "@genesiscz/utils/notifications"
    );
    const channels = await notificationsConfig.getChannels("genesis-tools");
    const { unconfiguredChannel } = await import("@genesiscz/utils/notifications/dispatch");
    if (!CHANNEL_NAMES.some((name) => channels[name].enabled && !unconfiguredChannel(name, channels))) {
        return ctx.pass("No notification channel is enabled.");
    }
    const report = await dispatchNotificationReport({
        app: "genesis-tools",
        id: ctx.args.id,
        title: ctx.args.title,
        message: ctx.args.reason,
        execute: genesisToolsRequestOpenCommand(ctx.args.id),
        sound: personConfigSchema.parse(ctx.areaConfig).notification.sound,
    });
    if (report.sent.length === 0) {
        // Nothing reached the person: the next way prints the command that opens the request.
        return ctx.pass("Every enabled notification channel failed to send the request.");
    }
    return report.delivered
        ? {
              id: ctx.args.id,
              status: "pending",
              reason: "The request was handed to the configured notification channels.",
          }
        : {
              id: ctx.args.id,
              status: "pending",
              reason: `Only ${report.sent.join(", ")} sent the request; it stays open.`,
          };
}

export async function printRequest(ctx: RequestContext): Promise<RequestOutcome | Pass> {
    if (ctx.facts.isTest()) {
        return ctx.pass("in-test: a test process never delivers a request");
    }
    const manual = genesisToolsRequestOpenCommand(ctx.args.id);
    out.log.info(`${ctx.args.title}\n${ctx.args.reason}\n${manual}`);
    return {
        id: ctx.args.id,
        status: "unreachable",
        reason: `No person surface answered. Open the request with ${manual}`,
        manual,
    };
}
