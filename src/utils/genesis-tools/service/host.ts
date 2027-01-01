import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type MethodDescriptor, type RpcHandler, type RpcHandlers, toRpcTable } from "@genesiscz/utils/api-descriptor";
import { isWatchDriverId } from "@genesiscz/utils/fs/watch-driver/registry";
import { createConfigStore } from "@genesiscz/utils/genesis-tools/actions/config";
import type { AnyActionDef } from "@genesiscz/utils/genesis-tools/actions/define";
import { type Area, type EngineDeps, liveEngineDeps } from "@genesiscz/utils/genesis-tools/actions/registry";
import { actionBudgetMs, explainAction, runAreaAction } from "@genesiscz/utils/genesis-tools/actions/run";
import { createStateStore } from "@genesiscz/utils/genesis-tools/actions/state";
import { AREAS } from "@genesiscz/utils/genesis-tools/areas";
import { createRequestJournal, type RequestView } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import {
    type RequestOutcome,
    requestOutcomeSchema,
    requestWindowDeadline,
} from "@genesiscz/utils/genesis-tools/areas/person/request";
import { createWorktreeService, type WorktreeService } from "@genesiscz/utils/genesis-tools/worktree/service";
import { logger } from "@genesiscz/utils/logger";
import { JSON_RPC_ERRORS, RpcError } from "@genesiscz/utils/rpc/errors";
import { type ServiceHost, startServiceHost } from "@genesiscz/utils/rpc/service-host";
import type { RpcCall, RpcConnection } from "@genesiscz/utils/rpc/socket-server";
import { type CallerHello, type VerifiedCallerReads, verifiedHello } from "@genesiscz/utils/rpc/verified-caller";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { isTestProcess } from "@genesiscz/utils/test-process";
import { z } from "zod";
import { personConfigSchema } from "../areas/person/deliveries";
import {
    NOTICE_SETTLE,
    type NoticeSettle,
    noticeFirstDue,
    noticesDueTogether,
    REQUEST_GROUP_NOTICE_ID,
    requestGroupNotice,
} from "../areas/person/request";
import { genesisToolsApi, type serviceMethods } from "./api";
import { genesisToolsServiceDir, type ServiceDoor, serviceActionDeadlineMs } from "./clients";

interface FaceState {
    methods: string[];
    caller: "person" | "agent" | "face";
    /** Whether an agent runs the process at the other end. Read once, when an action asks. */
    agentBehind?: boolean;
}

/** A caller names itself, so what the system shows behind its connection counts too: see `verifiedHello`. */
export function callerIsAgent(
    { state, peerPid }: Pick<RpcConnection<Pick<FaceState, "caller" | "agentBehind">>, "state" | "peerPid">,
    reads?: VerifiedCallerReads
): boolean {
    if (state.caller === "agent") {
        return true;
    }

    state.agentBehind ??= verifiedHello<CallerHello>({ role: "window" }, peerPid, reads).harness !== undefined;
    return state.agentBehind;
}

/** What a handler gets: the connection it answers, and a signal that aborts at its deadline or the caller's cancel. */
interface ServiceCall {
    connection: RpcConnection<FaceState>;
    signal: AbortSignal;
}

/**
 * Runs a handler under its deadline. At the deadline the handler's signal aborts (a write checks it right before the
 * file is replaced, an action starts no further step), and the caller is told that the outcome is unknown: a step
 * already under way can still finish.
 */
async function boundedCall(
    call: RpcCall<FaceState>,
    timeoutMs: number,
    handle: (signal: AbortSignal) => Promise<unknown>
): Promise<unknown> {
    const { method } = call;
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort(call.context.signal.reason);
    call.context.signal.addEventListener("abort", onCallerAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            const message = `GenesisTools service request failed: ${method} exceeded its ${timeoutMs} ms deadline; it was told to stop, and whether it changed anything is unknown`;
            logger.error({ method }, message);
            try {
                const dir = genesisToolsDir("logs");
                mkdirSync(dir, { recursive: true });
                const time = new Date().toLocaleTimeString("en-GB", { timeZone: "Europe/Prague", hour12: false });
                appendFileSync(join(dir, "app-perf.log"), `[${time}] [genesis-tools] ${message}\n`);
            } catch (error) {
                logger.warn({ error, method }, "Service deadline could not be written to the app monitor");
            }

            const error = new RpcError(1001, message);
            controller.abort(error);
            reject(error);
        }, timeoutMs);
    });
    try {
        return await Promise.race([handle(controller.signal), expired]);
    } finally {
        clearTimeout(timer);
        call.context.signal.removeEventListener("abort", onCallerAbort);
    }
}

/** Requests whose first notification came within NOTICE_SETTLE.windowMs of the one before: they share one banner. */
interface NoticeBurst {
    ids: string[];
    /** The ids handed in since the burst last showed. */
    queued: Set<string>;
    /** Whether a banner of this burst showed: a later request then waits for the longer quiet. */
    shown: boolean;
    lastAt: number;
    /** When the oldest queued id came: the wait for quiet never runs past its cap from here. */
    queuedSince: number;
    timer: ReturnType<typeof setTimeout> | null;
}

/** A call that is not an action (config, state, requests) finishes in seconds; this bounds a wedged one. */
const DEFAULT_CALL_DEADLINE_MS = 130_000;

const actionRunParams = z.object({ id: z.string(), timeoutMs: z.number().optional() });

/** The action `<area>.<action>` names, or null for every other method. */
function actionOf(id: string): AnyActionDef | null {
    const registry: Record<string, Area> = AREAS;
    const dot = id.indexOf(".");
    const area = dot > 0 && Object.hasOwn(registry, id.slice(0, dot)) ? registry[id.slice(0, dot)] : undefined;
    const name = id.slice(dot + 1);
    return area && Object.hasOwn(area.actions, name) ? (area.actions[name] ?? null) : null;
}

export async function startGenesisToolsService(
    options: {
        dir?: string;
        deps?: Partial<EngineDeps>;
        idleMs?: number;
        checkEveryMs?: number;
        /** The checkout to watch: a changed module under it retires the service once no call runs. */
        sourceRoot?: string;
        /** The worktree status watchers; a test passes one with the fake driver. */
        worktree?: WorktreeService;
        /** The areas the service runs; a test replaces the ways that post a banner. The names stay those of AREAS. */
        areas?: Record<string, Area>;
        /** How long first notifications wait to come together; a test shortens it. */
        noticeSettle?: Partial<NoticeSettle>;
    } = {}
): Promise<{ status: "running" } | { status: "started"; host: ServiceHost<FaceState>; deps: EngineDeps }> {
    if (isTestProcess() && (!options.dir || options.dir === genesisToolsServiceDir())) {
        throw new Error("in-test: the user's service cannot start in a test");
    }

    const dir = options.dir ?? genesisToolsServiceDir();
    const areas = options.areas ?? AREAS;
    const checkEveryMs = Math.max(100, options.checkEveryMs ?? 60_000);
    let host: ServiceHost<FaceState> | undefined;
    let offJournal: (() => void) | undefined;
    const journal = createRequestJournal({ dir: join(dir, "requests") });
    const worktree = options.worktree ?? createWorktreeService();
    const config = createConfigStore({ registry: areas, file: join(dir, "config.json") });
    const state = createStateStore({
        file: join(dir, "state.json"),
        onChange: (change) => host?.emit("state.changed", change),
    });
    const door: ServiceDoor = {
        journal,
        hasClient: (method) => host?.connections.some((c) => !c.closed && c.state.methods.includes(method)) ?? false,
        present: async (request, timeoutMs) => {
            const face = host?.connections.find((c) => !c.closed && c.state.methods.includes("request.present"));
            if (!face) {
                throw new Error("The request face disconnected.");
            }

            const { windowSeconds, callTimeoutMs } = requestWindowDeadline(timeoutMs, request.deadlineSeconds);
            return {
                ...requestOutcomeSchema.parse(
                    await face.request(
                        "request.present",
                        { ...request, deadlineSeconds: windowSeconds },
                        { timeoutMs: callTimeoutMs }
                    )
                ),
                via: "app-window",
                method: "click",
            };
        },
    };
    const deps = liveEngineDeps(areas, { ...options.deps, config, state, service: door });
    // The service's own terminal belongs to no caller on its socket: a prompt or a build offer there would wait for an
    // answer from a terminal the caller cannot see. A remote call skips the terminal ways; a local run keeps them.
    const callerDeps = (connection: RpcConnection<FaceState>): EngineDeps => ({
        ...deps,
        // A caller's first notification joins the burst queue; the service's own runs (deps) post theirs directly.
        service: { ...door, queueNotice: queueFirstNotice },
        facts: { ...deps.facts, isAgent: () => callerIsAgent(connection), hasTerminal: () => false },
    });
    const handlers: Record<string, RpcHandler<MethodDescriptor, ServiceCall>> = {};
    for (const [area, definition] of Object.entries(areas)) {
        for (const name of Object.keys(definition.actions)) {
            const id = `${area}.${name}`;
            handlers[id] = (params, call) =>
                runAreaAction(areas, id, params, callerDeps(call.connection), { signal: call.signal });
        }
    }

    /** An action call's host deadline: the engine's own budget, plus the time to send its expiry outcome back. */
    const callDeadlineMs = (method: string, params: unknown): number => {
        const run = method === "actions.run" ? actionRunParams.safeParse(params) : null;
        // requests.present runs person.showWindow inside the call, so it gets that action's deadline.
        const action = actionOf(
            run?.success ? run.data.id : method === "requests.present" ? "person.showWindow" : method
        );

        if (!action) {
            return DEFAULT_CALL_DEADLINE_MS;
        }

        return serviceActionDeadlineMs(actionBudgetMs(action, run?.success ? run.data.timeoutMs : undefined));
    };
    const extra: RpcHandlers<{ methods: typeof serviceMethods }, ServiceCall> = {
        hello: (params, { connection }) => {
            connection.state.methods = params.methods;
            connection.state.caller = params.caller;
            return { protocol: 1, methods: genesisToolsApi.methods.map((m) => m.name) };
        },
        "actions.run": (params, call) => {
            if (!actionOf(params.id)) {
                throw new RpcError(JSON_RPC_ERRORS.invalidParams, `actions.run: no action "${params.id}"`);
            }

            return runAreaAction(areas, params.id, params.args ?? {}, callerDeps(call.connection), {
                timeoutMs: params.timeoutMs,
                signal: call.signal,
            });
        },
        // The caller's facts, as actions.run uses: explain names the way a run from this caller would take.
        "actions.explain": (params, call) => explainAction(areas, params.id, callerDeps(call.connection), params),
        "config.get": (params) => (params.path.includes(".") ? config.get(params.path) : config.resolve(params.path)),
        "config.set": async (params, { signal }) => {
            await config.set(params.path, params.value, { signal });
            return { changed: true };
        },
        "config.unset": async (params, { signal }) => {
            await config.unset(params.path, { signal });
            return { changed: true };
        },
        "state.report": async (params, { signal }) => {
            await state.report(params.area, params.key, params.value, { signal });
            return { reported: true };
        },
        "requests.post": (params) => journal.post(params),
        "requests.get": (params) => journal.get(params.id),
        "requests.list": (params) => journal.list({ limit: params.limit }),
        "requests.present": async (params, call) => {
            const view = journal.get(params.id);
            if (!view) {
                throw new Error(`request ${params.id} does not exist`);
            }

            if (view.outcome.status !== "pending") {
                return view.outcome;
            }

            // The service presents the request itself and records only the answer of that presentation, so no
            // client can hand in an answer for the person. A click on the notification passes takesFocus.
            const takesFocus =
                params.takesFocus ?? personConfigSchema.parse(config.resolve("person")).dialog.takesFocus;
            const shown = await runAreaAction(
                areas,
                "person.showWindow",
                { ...view.request, takesFocus },
                callerDeps(call.connection),
                { signal: call.signal }
            );
            const outcome: RequestOutcome =
                shown.status === "ran"
                    ? requestOutcomeSchema.parse(shown.value)
                    : {
                          id: view.id,
                          status: "unreachable",
                          reason:
                              shown.skipped.map((skip) => skip.reason).join("; ") || "No request surface could run.",
                      };
            if (outcome.status === "done" || outcome.status === "declined") {
                return journal.settle(view.id, outcome.status, outcome.reason, {
                    via: outcome.via,
                    method: outcome.method,
                    picked: outcome.picked,
                    chosen: outcome.chosen,
                    remember: outcome.remember,
                });
            }

            return outcome;
        },
        "requests.withdraw": (params) => journal.withdraw(params.id),
        "requests.notice": (params) => ({ queued: queueFirstNotice(params.id) }),
        "worktree.snapshot": (params, { signal }) => {
            if (!isWatchDriverId(params.driver)) {
                return { state: "unavailable", reason: "no-driver" };
            }

            return worktree.snapshot({ ...params, driver: params.driver }, signal);
        },
        "worktree.watchers": () => worktree.watchers(),
    };
    Object.assign(handlers, extra);
    const table = toRpcTable<typeof genesisToolsApi, ServiceCall>(genesisToolsApi, handlers);
    let repeating = false;
    /** Aborts when the host stops: a repeat pass then sends and records nothing more, so a new host owns the requests. */
    const stopping = new AbortController();
    const settle: NoticeSettle = { ...NOTICE_SETTLE, ...options.noticeSettle };
    /** The burst whose first notifications the service shows; a request after its window starts a new one. */
    let burst: NoticeBurst | null = null;
    /** One burst shows at a time, so a banner never races the one before it. */
    let showing: Promise<void> = Promise.resolve();
    /** The requests whose first notification waits in a burst here; the repeat pass leaves them to their burst. */
    const awaitingBanner = new Set<string>();

    /** One banner for several waiting requests; true when it showed. */
    async function showTogether(views: RequestView[]): Promise<boolean> {
        const result = await runAreaAction(areas, "person.notifyGroup", requestGroupNotice(views), deps, {
            timeoutMs: 15_000,
            signal: stopping.signal,
        });
        return !stopping.signal.aborted && result.status === "ran";
    }

    /** A request's own banner; true when it showed and the request still waits. */
    async function showAlone(view: RequestView): Promise<boolean> {
        const result = await runAreaAction(areas, "person.notifyThenAsk", view.request, deps, {
            timeoutMs: 15_000,
            signal: stopping.signal,
        });
        return (
            !stopping.signal.aborted &&
            result.status === "ran" &&
            typeof result.value === "object" &&
            result.value !== null &&
            "status" in result.value &&
            result.value.status === "pending" &&
            journal.get(view.id)?.state === "waiting"
        );
    }

    /** Each request that still waits counts the banner as one more showing. */
    function recordShown(views: RequestView[], noticeId: string): void {
        const at = new Date().toISOString();
        for (const view of views) {
            if (journal.get(view.id)?.state === "waiting") {
                journal.append(view.id, { type: "delivered", at, channel: "notification", noticeId });
            }
        }
    }

    /**
     * Takes a waiting request's first notification; the caller records its delivery as `queued`. The banner shows once
     * the burst has been quiet for a while (NOTICE_SETTLE): alone when the request is the burst's only waiting one, else
     * as one banner for all of them, so an agent batch of 16 meeting notices shows one banner, not 16. The service
     * records each banner that shows; a queued one that never showed (the service stopped, the banner failed) shows on
     * a later repeat pass.
     */
    function queueFirstNotice(id: string): boolean {
        if (stopping.signal.aborted || journal.get(id)?.state !== "waiting") {
            return false;
        }

        const now = Date.now();
        if (!burst || now - burst.lastAt > settle.windowMs) {
            burst = { ids: [], queued: new Set(), shown: false, lastAt: now, queuedSince: now, timer: null };
        }

        const current = burst;
        if (current.queued.size === 0) {
            current.queuedSince = now;
        }

        if (!current.ids.includes(id)) {
            current.ids.push(id);
        }

        current.queued.add(id);
        awaitingBanner.add(id);
        current.lastAt = now;
        if (current.timer) {
            clearTimeout(current.timer);
        }

        // Before the burst's first banner a short quiet gathers a batch posted at once; after it a longer one gathers
        // the rest of a batch that comes seconds apart into one more banner.
        const quietMs = current.shown ? settle.burstMs : settle.firstMs;
        const capMs = current.shown ? settle.windowMs : settle.burstMs;
        current.timer = setTimeout(
            () => {
                current.timer = null;
                showing = showing.then(() => showBurst(current));
            },
            Math.max(0, Math.min(quietMs, current.queuedSince + capMs - now))
        );
        return true;
    }

    /** Shows what a burst queued: one banner for all its waiting requests, or a request's own when it waits alone. */
    async function showBurst(current: NoticeBurst): Promise<void> {
        const queued = new Set(current.queued);
        current.queued.clear();
        try {
            const waiting = current.ids.flatMap((id) => {
                const view = journal.get(id);
                return view?.state === "waiting" ? [view] : [];
            });
            const fresh = waiting.filter((view) => queued.has(view.id));
            if (fresh.length === 0 || stopping.signal.aborted) {
                return;
            }

            // The group banner names every waiting request of the burst: for one that showed before, it is one more
            // showing, and it counts toward repeatTimes like a repeat does.
            const { grouping } = personConfigSchema.parse(config.resolve("person")).notification;
            if (grouping === "grouped" && waiting.length > 1 && (await showTogether(waiting))) {
                recordShown(waiting, REQUEST_GROUP_NOTICE_ID);
                current.shown = true;
                return;
            }

            // One waiting request, grouping turned off, or no group banner could show: each request shows its own.
            for (const view of fresh) {
                if (stopping.signal.aborted) {
                    return;
                }

                if (journal.get(view.id)?.state === "waiting" && (await showAlone(view))) {
                    recordShown([view], view.id);
                    current.shown = true;
                }
            }
        } catch (error) {
            logger.warn({ error }, "GenesisTools first request notification failed");
        } finally {
            for (const id of queued) {
                awaitingBanner.delete(id);
            }
        }
    }

    async function repeatNotices(): Promise<void> {
        if (repeating || stopping.signal.aborted) {
            return;
        }

        repeating = true;
        try {
            const policy = personConfigSchema.parse(config.resolve("person")).notification;
            const pending = journal.pending();
            const now = Date.now();
            // A first notification queued but never shown shows now, also with repeatTimes 0; one that still waits in a
            // burst here shows with its burst.
            const first = pending.filter(
                (view) => !awaitingBanner.has(view.id) && noticeFirstDue(view, now, settle.windowMs)
            );
            const due = [...first, ...noticesDueTogether(pending, policy, now)];
            if (policy.grouping === "grouped" && due.length > 1) {
                if (await showTogether(due)) {
                    recordShown(due, REQUEST_GROUP_NOTICE_ID);
                }

                return;
            }

            for (const view of due) {
                if (stopping.signal.aborted) {
                    return;
                }

                // An earlier notification of this loop awaited; the request may have been answered or withdrawn since.
                if (journal.get(view.id)?.state !== "waiting") {
                    continue;
                }

                if (await showAlone(view)) {
                    recordShown([view], view.id);
                }
            }
        } catch (error) {
            logger.warn({ error }, "GenesisTools request repeat failed");
        } finally {
            repeating = false;
        }
    }

    const offConfig = config.onChange((change) => host?.emit("config.changed", { ...change }));
    const offEvents = deps.events.on((event) =>
        host?.emit(`${event.area}.${event.event}`, { payload: event.payload, at: event.at })
    );
    const started = await startServiceHost({
        dir,
        label: "GenesisTools service",
        logScope: "genesis-tools-service",
        protocol: 1,
        state: (): FaceState => ({ methods: [], caller: "person" }),
        call: async (call: RpcCall<FaceState>) =>
            boundedCall(call, callDeadlineMs(call.method, call.params), (signal) =>
                table.call(call.method, call.params, { connection: call.connection, signal })
            ),
        idleMs: options.idleMs ?? 600_000,
        checkEveryMs,
        sourceRoot: options.sourceRoot,
        onCheck: () => {
            void repeatNotices();
        },
        keepAlive: { idle: () => journal.pending().length > 0 },
        onStopped: () => {
            if (burst?.timer) {
                clearTimeout(burst.timer);
            }

            void worktree.dispose();
            stopping.abort(new Error("the GenesisTools service stopped"));
            offConfig();
            offJournal?.();
            offEvents();
        },
    });
    if (started.status === "running") {
        offConfig();
        offEvents();
        return { status: "running" };
    }

    host = started.host;
    try {
        offJournal = journal.followChanges((view) => started.host.emit("request.changed", view), checkEveryMs);
    } catch (error) {
        host.stop("request journal watcher failed to start");
        throw error;
    }

    return { status: "started", host, deps };
}
