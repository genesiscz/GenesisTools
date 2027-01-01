import { spawnToolDetached } from "@genesiscz/utils/cli/tools";
import {
    type ActionDef,
    type ActionOutcome,
    defineAction,
    type WayName,
} from "@genesiscz/utils/genesis-tools/actions/define";
import { APP_FACES, type AppFaceFlag } from "@genesiscz/utils/genesis-tools/capability/generated/app-surface";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { z } from "zod";
import { Delivery, type DeliveryName, deliverySchema } from "./deliveries";
import type { RequestJournal, RequestView } from "./journal";
import { requestActionLine, requestActionSchema, requestButtonLabelSchema } from "./request-actions";

/** One thing a request asks about, ticked on its own: what it is, the words it rests on, and a button to check it. */
export const requestRowSchema = z.object({
    id: z.string().min(1).max(200),
    title: z.string().min(1).max(200),
    /** The words the row rests on, shown quoted (what the person said, as an agent relayed it). */
    quote: z.string().max(2000).optional(),
    /** One more line under the title (where, when, who relayed it). */
    detail: z.string().max(500).optional(),
    action: requestActionSchema.optional(),
    /** Whether the row starts ticked. Absent is ticked; a row with `false` is covered only when a person ticks it. */
    ticked: z.boolean().optional(),
    /**
     * Whether what the row names can be used now. `false` dims the row (its detail says why), `true` never dims it,
     * ticked or not. Absent, a window dims a row that is unticked, as before this field.
     */
    available: z.boolean().optional(),
    /** `false`: a person cannot tick the row, because what it names cannot be used at all. Absent is true. */
    selectable: z.boolean().optional(),
    /**
     * A menu on the row (which model answers): the first option is chosen at first. The chosen id comes back in the
     * outcome's `chosen`, by row id. A surface without menus covers the first option.
     */
    choice: z
        .object({
            label: z.string().trim().min(1).max(40),
            options: z
                .array(z.object({ id: z.string().min(1).max(200), title: z.string().min(1).max(100) }))
                .min(2)
                .max(12),
        })
        .optional(),
});

/** A request id: the journal stores it whole in the posted event and names the file by its digest. */
export const REQUEST_ID_PATTERN = /^[a-zA-Z0-9:._-]{1,500}$/;

export const noticeInputSchema = z.object({
    kind: z.literal("notice"),
    id: z.string().regex(REQUEST_ID_PATTERN),
    title: z.string().min(1).max(200),
    reason: z.string().min(1).max(20_000),
    /** The window a click on this request opens. */
    open: z
        .object({
            window: z.enum(Object.keys(APP_FACES) as AppFaceFlag[]),
            args: z.array(z.string().max(500)).max(20),
        })
        .optional(),
    /**
     * What the decision is about, as rows the window shows under the reason (Meeting, Time, Person); `help` is the
     * row's tooltip. Absent, the reason alone says it, as before these fields.
     */
    fields: z
        .array(
            z.object({
                label: z.string().trim().min(1).max(40),
                value: z.string().min(1).max(500),
                help: z.string().max(500).optional(),
            })
        )
        .max(12)
        .optional(),
    /**
     * A long text the request is about, in a file: the window shows it closed, and reads it only when the person opens
     * it. Only a file of the sends folder is read (`ai/consent/sends-file.ts`).
     */
    textFile: z
        .object({
            title: z.string().trim().min(1).max(100),
            file: z.string().min(1).max(1_000),
            bytes: z.number().int().nonnegative(),
            words: z.number().int().nonnegative(),
        })
        .optional(),
    /** Extra buttons that keep the window open and answer nothing (play the clip it asks about, open a page). */
    actions: z.array(requestActionSchema).max(4).optional(),
    /** The words on the answering buttons: `confirm` answers done, `decline` answers declined. */
    buttons: z
        .object({ confirm: requestButtonLabelSchema.optional(), decline: requestButtonLabelSchema.optional() })
        .optional(),
    /**
     * The things one answer covers, each with its own tick (all ticked at first) and its own extra button (Play the
     * clip it is about). `confirm` answers done with the ids still ticked (`picked` on the outcome); with every row
     * unticked it cannot be pressed. A surface without ticks (the system dialog, a terminal) lists the rows, and its
     * confirm covers the rows ticked at first only; the others it lists as not covered.
     */
    rows: z.array(requestRowSchema).min(1).max(40).optional(),
    /**
     * The sentence at the foot of the window about what the answer covers, in place of the window's own; "" says
     * nothing. Extra buttons still say what they do.
     */
    footnote: z.string().max(500).optional(),
    /** An SF Symbol drawn as the window's large picture, in place of the app's own icon. */
    picture: z.string().min(1).max(100).optional(),
    /** A second, small SF Symbol at the upper corner of `picture`. */
    pictureAccent: z.string().min(1).max(100).optional(),
    /**
     * "How long should this answer hold": the choices of a menu, the first one chosen at first and the safe one. The
     * chosen id comes back as `remember`. A surface without the menu returns none.
     */
    remember: z
        .array(z.object({ id: z.string().min(1).max(100), title: z.string().min(1).max(200) }))
        .min(2)
        .max(16)
        .optional(),
});
export type NoticeInput = z.infer<typeof noticeInputSchema>;
export type RequestRow = z.infer<typeof requestRowSchema>;

/**
 * The rows a confirm covers on a surface without ticks: those ticked at first. Undefined when every row is ticked, so
 * the answer covers all of them as it always did.
 */
export function rowsCoveredWithoutTicks(request: Pick<NoticeInput, "rows">): string[] | undefined {
    const rows = request.rows ?? [];
    return rows.some((row) => row.ticked === false)
        ? rows.filter((row) => row.ticked !== false).map((row) => row.id)
        : undefined;
}

/**
 * The request as plain text, for a surface that shows no rows and no buttons (the system dialog, a terminal): the
 * reason, then each field as `Label: value`, then each action as the command or page a person can use instead.
 */
export function requestPlainText(
    request: Pick<NoticeInput, "reason" | "fields" | "actions" | "rows" | "textFile">
): string {
    const fields = [
        ...(request.fields ?? []).map((field) => `${field.label}: ${field.value}`),
        ...(request.textFile ? [`${request.textFile.title}: ${request.textFile.file}`] : []),
    ];
    const actions = (request.actions ?? []).map((action) => requestActionLine(action));
    const lines = (row: RequestRow): string[] => [
        `- ${row.title}${row.quote ? `: "${row.quote}"` : ""}`,
        ...(row.detail ? [`  ${row.detail}`] : []),
        ...(row.choice
            ? [
                  `  ${row.choice.label}: ${row.choice.options[0].title} (a window can also pick ${row.choice.options
                      .slice(1)
                      .map((option) => option.title)
                      .join(", ")})`,
              ]
            : []),
        ...(row.action ? [`  ${requestActionLine(row.action)}`] : []),
    ];
    const ticked = (request.rows ?? []).filter((row) => row.ticked !== false);
    const unticked = (request.rows ?? []).filter((row) => row.ticked === false);
    const heading = unticked.length
        ? "Confirming here covers only these rows."
        : "Confirming here covers every row below.";
    const covers = [
        ...(ticked.length ? ["", heading, ...ticked.flatMap(lines)] : []),
        ...(unticked.length ? ["", "Not covered here:", ...unticked.flatMap(lines)] : []),
    ];
    return [request.reason, ...(fields.length || actions.length ? ["", ...fields, ...actions] : []), ...covers].join(
        "\n"
    );
}

export const requestSchema = noticeInputSchema.extend({
    createdAt: z.string().datetime(),
    deadlineSeconds: z.number().positive().optional(),
    takesFocus: z.boolean().optional(),
});
export type PersonRequest = z.infer<typeof requestSchema>;

export const requestStatusSchema = z.enum(["done", "failed", "declined", "obsolete", "pending", "unreachable"]);
export const requestOutcomeSchema = z.object({
    id: z.string(),
    status: requestStatusSchema,
    reason: z.string().nullable(),
    method: z.enum(["click", "terminal", "touch-id", "password"]).optional(),
    via: z.string().optional(),
    elevation: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    exitCode: z.number().int().nullable().optional(),
    outputTail: z.string().optional(),
    verified: z.boolean().nullable().optional(),
    manual: z.string().optional(),
    /** A request with `rows` answered done in a window with ticks: the ids still ticked. Absent covers every row. */
    picked: z.array(z.string()).optional(),
    /** The chosen option of each picked row with a `choice`, by row id; absent from a surface without menus. */
    chosen: z.record(z.string(), z.string()).optional(),
    /** The chosen "how long" of a request with `remember`; absent from a surface without the menu. */
    remember: z.string().optional(),
});
export type RequestOutcome = z.infer<typeof requestOutcomeSchema>;
export const requestConfigSchema = z.object({ delivery: deliverySchema.default(Delivery.askNow) });

/**
 * The person pressed the confirm button of a surface that showed the request itself. Opening its notification, or marking
 * it handled in a list, shows nothing of what it asks, so neither is a yes.
 */
export function answeredInWindow(outcome: RequestOutcome): boolean {
    return (
        outcome.status === "done" &&
        (outcome.via === "app-window" ||
            outcome.via === "system-dialog" ||
            outcome.via === "terminal" ||
            outcome.via === "native")
    );
}

/** What an app window's answer needs besides the window itself: starting the app, and sending the answer back. */
export const WINDOW_REPLY_RESERVE_MS = 5_000;

/**
 * One deadline for a request window and the call that waits for it. The window counts its seconds from when it
 * arrives, after the app started, so it gets the caller's time less a reserve for that start and the reply: an answer
 * given before the deadline the window shows still reaches the caller.
 */
export function requestWindowDeadline(
    timeoutMs: number,
    deadlineSeconds: number | undefined
): { windowSeconds: number; callTimeoutMs: number } {
    const reserveMs = Math.min(WINDOW_REPLY_RESERVE_MS, Math.floor(timeoutMs / 4));
    const windowMs = Math.max(1, Math.min((deadlineSeconds ?? Number.POSITIVE_INFINITY) * 1000, timeoutMs - reserveMs));
    return { windowSeconds: windowMs / 1000, callTimeoutMs: Math.max(1, Math.min(timeoutMs, windowMs + reserveMs)) };
}

/**
 * A click consumes a pending request only after its target opens or the person answers the request window. One worker
 * at a time presents a request, and it reads the request's state again under that claim before any effect.
 */
export async function presentPostedRequest(options: {
    view: RequestView;
    journal: RequestJournal;
    openWindow?: (target: NonNullable<PersonRequest["open"]>) => Promise<ActionOutcome<unknown>>;
    showRequest: (request: PersonRequest) => Promise<RequestOutcome>;
}): Promise<RequestOutcome> {
    const { view, journal, openWindow, showRequest } = options;
    if (view.outcome.status !== "pending") {
        return view.outcome;
    }

    const claim = await journal.claim(view.id, async (current) => {
        if (openWindow && current.request.open) {
            const opened = await openWindow(current.request.open);
            if (opened.status === "ran") {
                return journal.settle(current.id, "done", null, {
                    via: "notification",
                    method: "click",
                    picked: rowsCoveredWithoutTicks(current.request),
                });
            }

            const after = journal.get(current.id);
            if (after && after.outcome.status !== "pending") {
                return after.outcome;
            }
        }

        return showRequest(current.request);
    });
    if (claim.claimed) {
        return claim.value;
    }

    return claim.view.outcome.status === "pending"
        ? { ...claim.view.outcome, reason: "Another worker is presenting this request." }
        : claim.view.outcome;
}

/** Whether a surface took the request: a retry of the same id then waits instead of delivering it again. */
function wasDelivered(view: RequestView): boolean {
    return view.events.some((event) => event.type === "delivered");
}

/**
 * Whether a waiting request that went out as a notification should show again now: its last notification is at least
 * `repeatAfterMinutes` old and it has shown at most `repeatTimes` times beyond the first. Without the limit, a request
 * nobody answered showed again every 30 minutes for days (16 meeting notices, 168 times each, 2026-12-09 to 12-13).
 */
export function noticeRepeatDue(
    view: RequestView,
    policy: { repeatAfterMinutes: number; repeatTimes: number },
    nowMs: number
): boolean {
    if (view.state !== "waiting" || policy.repeatAfterMinutes <= 0 || policy.repeatTimes <= 0) {
        return false;
    }

    // A first notification the service only queued is no showing: it neither counts nor starts the interval.
    const shown = shownDeliveries(view);
    const notifications = shown.filter((event) => event.channel === "notification");
    const last = shown.at(-1);
    if (last?.channel !== "notification" || notifications.length > policy.repeatTimes) {
        return false;
    }

    return nowMs - Date.parse(last.at) >= policy.repeatAfterMinutes * 60_000;
}

type DeliveredEvent = Extract<RequestView["events"][number], { type: "delivered" }>;

/** The deliveries a surface showed, in order; a first notification the service only queued is left out. */
function shownDeliveries(view: RequestView): DeliveredEvent[] {
    return view.events.flatMap((event) => (event.type === "delivered" && !event.queued ? [event] : []));
}

/**
 * Whether a waiting request's first notification went into the service's burst queue at least `graceMs` ago and
 * never showed (the service stopped before its quiet ended, or the banner failed). It then shows on the service's next
 * pass, also with `repeatTimes` 0: before, such a request was recorded as notified and never showed a banner.
 */
export function noticeFirstDue(view: RequestView, nowMs: number, graceMs: number): boolean {
    const queued = view.events.find((event) => event.type === "delivered" && event.queued);
    return (
        view.state === "waiting" &&
        queued !== undefined &&
        shownDeliveries(view).length === 0 &&
        nowMs - Date.parse(queued.at) >= graceMs
    );
}

/** The id of the one banner that stands for several requests that fall due together: a newer one replaces it. */
export const REQUEST_GROUP_NOTICE_ID = "genesis-tools-requests";

/** A request whose notification falls due this soon after the first due one shows in the same banner. */
export const NOTICE_GROUP_WINDOW_MS = 5 * 60_000;

/**
 * How the service shows the first notifications of a burst (`requests.notice`). A request whose first notification
 * comes within `windowMs` of the one before joins that burst. The burst's first banner waits for `firstMs` of quiet
 * (at most `burstMs`), so a batch posted at once shows as one banner. Once a banner showed, later requests wait for
 * `burstMs` of quiet (at most `windowMs`), and the burst shows again as one banner for all its waiting requests.
 * Before this, an agent batch that posted 13 meeting notices 6 to 31 s apart (2026-12-09) showed 13 banners.
 */
export const NOTICE_SETTLE = { firstMs: 2_000, burstMs: 60_000, windowMs: NOTICE_GROUP_WINDOW_MS };
export type NoticeSettle = typeof NOTICE_SETTLE;
/** What `requests.notice` answers: false when the request does not wait, and the caller then posts the banner. */
export const noticeQueuedSchema = z.object({ queued: z.boolean() });
/**
 * The `via` of the outcome a first notification the service queued answers with: the caller then records its delivery
 * as `queued`, and the service records the banner when it shows.
 */
export const NOTICE_QUEUED_VIA = "notification-queue";

/**
 * The waiting requests whose notification shows now. With `grouping: "grouped"`, a request that falls due within
 * NOTICE_GROUP_WINDOW_MS of now comes along with the due ones, so an agent batch (16 meeting notices posted minutes
 * apart) shows again as one banner, not as one banner per request.
 */
export function noticesDueTogether(
    views: readonly RequestView[],
    policy: { repeatAfterMinutes: number; repeatTimes: number; grouping: "grouped" | "separate" },
    nowMs: number
): RequestView[] {
    const due = views.filter((view) => noticeRepeatDue(view, policy, nowMs));
    if (due.length === 0 || policy.grouping !== "grouped") {
        return due;
    }

    return views.filter((view) => noticeRepeatDue(view, policy, nowMs + NOTICE_GROUP_WINDOW_MS));
}

/** The most request ids one group banner names: the requests whose own banners it takes out of Notification Center. */
export const REQUEST_GROUP_MAX_IDS = 500;

export const requestGroupNoticeSchema = z.object({
    title: z.string().min(1).max(200),
    message: z.string().min(1).max(20_000),
    ids: z.array(z.string().regex(REQUEST_ID_PATTERN)).min(2).max(REQUEST_GROUP_MAX_IDS),
});
export type RequestGroupNotice = z.infer<typeof requestGroupNoticeSchema>;
export const requestGroupNoticeResultSchema = z.object({ id: z.string() });

/** The kinds of request one group banner names; the rest is "and N more". */
const GROUP_NOTICE_KINDS = 4;

/**
 * The one banner for several waiting requests: the count in its title, each title (with its count) in its text. Its
 * ids are those of the first REQUEST_GROUP_MAX_IDS requests: a burst of more still shows one banner with the whole
 * count, and the requests past the limit keep their own banners beside it.
 */
export function requestGroupNotice(views: readonly RequestView[]): RequestGroupNotice {
    const counts = new Map<string, number>();
    for (const view of views) {
        counts.set(view.request.title, (counts.get(view.request.title) ?? 0) + 1);
    }

    const kinds = [...counts].map(([title, count]) => (count > 1 ? `${title} (${count})` : title));
    const shown = kinds.slice(0, GROUP_NOTICE_KINDS);
    const more = kinds.length - shown.length;
    return {
        title: `${views.length} requests wait for you`,
        message: [...shown, ...(more > 0 ? [`and ${more} more`] : []), "Click to see the list."].join("\n"),
        ids: views.slice(0, REQUEST_GROUP_MAX_IDS).map((view) => view.id),
    };
}

/** The request window takes at most 40 rows, so the list shows the 40 oldest waiting requests. */
export const WAITING_LIST_MAX_ROWS = 40;

/**
 * The list a group banner's click opens: one window with a ticked row per waiting request. Done settles the rows the
 * person left ticked as done; Not now answers none of them, so each stays waiting.
 */
export async function presentWaitingRequests(options: {
    views: readonly RequestView[];
    journal: Pick<RequestJournal, "get" | "settle">;
    show: (request: PersonRequest) => Promise<RequestOutcome>;
    now?: () => Date;
}): Promise<{ done: string[]; waiting: string[]; outcome: RequestOutcome | null }> {
    const waiting = options.views
        .filter((view) => view.state === "waiting")
        .sort((a, b) => Date.parse(a.request.createdAt) - Date.parse(b.request.createdAt))
        .slice(0, WAITING_LIST_MAX_ROWS);
    if (waiting.length === 0) {
        return { done: [], waiting: [], outcome: null };
    }

    // A request id may be longer than a row id may be, so the rows count.
    const rowIds = waiting.map((_, index) => `request-${index + 1}`);
    const outcome = await options.show({
        kind: "notice",
        id: "requests:waiting",
        title: waiting.length === 1 ? "1 request waits for you" : `${waiting.length} requests wait for you`,
        reason: "Tick the requests you have dealt with and press Done. Not now leaves every one of them waiting.",
        buttons: { confirm: "Done", decline: "Not now" },
        rows: waiting.map((view, index) => ({
            id: rowIds[index],
            title: view.request.title,
            detail: view.request.reason.slice(0, 500),
        })),
        createdAt: (options.now?.() ?? new Date()).toISOString(),
    });
    const ids = waiting.map((view) => view.id);
    if (outcome.status !== "done") {
        return { done: [], waiting: ids, outcome };
    }

    const picked = new Set(outcome.picked ?? rowIds);
    const done: string[] = [];
    for (const [index, view] of waiting.entries()) {
        if (!picked.has(rowIds[index]) || options.journal.get(view.id)?.state !== "waiting") {
            continue;
        }

        await options.journal.settle(view.id, "done", null, { via: "request-list", method: "click" });
        done.push(view.id);
    }

    return { done, waiting: ids.filter((id) => !done.includes(id)), outcome };
}

/** The surface that took the request, from the way that ran and what it answered. */
function deliveredChannel(
    delivery: DeliveryName,
    ran: { via: WayName },
    value: RequestOutcome
): "dialog" | "notification" | "terminal" {
    if (value.via === "terminal") {
        return "terminal";
    }

    if (delivery === Delivery.notifyThenAsk || (delivery === Delivery.askElseNotify && ran.via !== "native")) {
        return "notification";
    }

    return "dialog";
}

/** A preset owns the request text and default delivery; callers only supply the preset's typed args. */
export function defineRequest<TArgs extends z.ZodType>(spec: {
    summary: string;
    args: TArgs;
    delivery: DeliveryName;
    wait: "settled" | "posted";
    build: (args: z.output<TArgs>) => NoticeInput;
}): ActionDef<TArgs, typeof requestOutcomeSchema, typeof requestConfigSchema> {
    return defineAction({
        onTimeout: (args) => ({
            id: spec.build(args).id,
            status: "pending",
            reason: "The caller's deadline passed; the request stays open.",
        }),
        summary: spec.summary,
        args: spec.args,
        result: requestOutcomeSchema,
        config: z.object({ delivery: deliverySchema.default(spec.delivery) }),
        native: async (ctx) => {
            if (ctx.facts.isTest()) {
                return ctx.pass("in-test: a test process never posts a person request");
            }
            const { createRequestJournal } = await import("./journal");
            const journal = ctx.service?.journal ?? createRequestJournal();
            const post = await journal.postOnce({ input: spec.build(ctx.args), timeoutMs: ctx.timeoutMs });
            const posted = post.view;
            const answerOf = (outcome: RequestOutcome): RequestOutcome | Promise<RequestOutcome> =>
                outcome.status !== "pending" ||
                spec.wait === "posted" ||
                ctx.config.delivery === Delivery.notifyThenAsk ||
                ctx.facts.isAgent()
                    ? outcome
                    : journal.wait(posted.id, ctx.timeoutMs);
            if (posted.outcome.status !== "pending" || (!post.created && wasDelivered(posted))) {
                return answerOf(posted.outcome);
            }

            // A first post, or a retry of a post that no surface took yet.
            if (ctx.facts.isAgent() && ctx.config.delivery === Delivery.askNow) {
                refuseHostEffectInTest("request worker", "Inject a worker launcher in tests.");
                spawnToolDetached(["genesis-tools", "request", "run", "--", posted.id], { reparent: true });
                return {
                    id: posted.id,
                    status: "pending",
                    reason: "A detached worker is showing the request; the agent does not wait for a person.",
                };
            }

            const claim = await journal.claim(posted.id, async (current): Promise<RequestOutcome | null> => {
                if (wasDelivered(current)) {
                    return null;
                }

                const ran = await ctx.person[ctx.config.delivery](
                    // The focus setting is the person area's; the window's own way reads it (`withFocusChoice`).
                    { ...current.request, deadlineSeconds: ctx.timeoutMs / 1000 },
                    // The nested delivery stops at this action's deadline or the caller's cancel.
                    { timeoutMs: ctx.timeoutMs, signal: ctx.signal }
                );
                if (ran.status !== "ran") {
                    return {
                        id: current.id,
                        status: "unreachable",
                        reason: ran.skipped.map((s) => s.reason).join("; "),
                    };
                }

                const value = ran.value;
                if (value.status === "unreachable") {
                    return value;
                }

                journal.append(current.id, {
                    type: "delivered",
                    at: new Date().toISOString(),
                    channel: deliveredChannel(ctx.config.delivery, ran, value),
                    noticeId: current.id,
                    // The service shows the banner later and records it then; until it does, this is no showing.
                    ...(value.via === NOTICE_QUEUED_VIA ? { queued: true } : {}),
                });
                if (value.status !== "pending") {
                    return journal.settle(current.id, value.status, value.reason, {
                        via: value.via,
                        method: value.method,
                        picked: value.picked,
                        chosen: value.chosen,
                        remember: value.remember,
                    });
                }

                return value;
            });
            if (!claim.claimed) {
                return answerOf(claim.view.outcome);
            }

            if (claim.value === null) {
                return answerOf(journal.get(posted.id)?.outcome ?? posted.outcome);
            }

            return claim.value.status === "unreachable" ? claim.value : answerOf(claim.value);
        },
    });
}
