import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { isInteractive, toolCommand } from "@genesiscz/utils/cli";
import { formatBytes, formatCount } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import {
    type ApprovalAsker,
    type ApprovalDeps,
    ApprovalUpdates,
    appendRmLedger,
    approvalAsker,
    approvalDenyReason,
    createRmRequest,
    DEFAULT_APPROVAL_DEPS,
    freesNote,
    freshMeasurement,
    hardDenyReason,
    kickDrainer,
    listRmRequests,
    loadRmMeasurementOf,
    loadRmRequest,
    lockRmRequest,
    mayDenyRmRequest,
    measureRmRequest,
    pruneReason,
    pruneRmRequests,
    RM_APPROVED_TRASH_MINUTES,
    type RmCaller,
    type RmRequest,
    type RmRequestTarget,
    type RmSweepResult,
    recoverAsideJournals,
    rememberOptions,
    requestLive,
    reserveRmRequestId,
    resolveTarget,
    ruleCoverage,
    updateRmRequest,
} from "@genesiscz/utils/rm";
import type { Command } from "commander";
import pc from "picocolors";
import {
    type ApprovalDenyCheck,
    type ApproveEntry,
    applyApprovalAnswer,
    approvalRequestInfo,
    approvalRows,
    CAME_BACK_REASON,
    cameBack,
    closeAllLost,
    denyRequest,
    dropLostCopies,
    nothingLeft,
    printDenyOutcome,
    reportLostCopies,
    savedSizes,
    waitingPutBack,
    waitingPutBackLine,
} from "../lib/approve";
import { measureFreeable } from "../lib/freeable";
import {
    buildRequestViews,
    renderPickerLegend,
    renderPickerRow,
    renderRequestDetail,
    renderRequestList,
} from "../lib/requests-view";
import {
    minutesOption,
    type PersonAnswer,
    printRequestHint,
    type RunContext,
    requestRuleContext,
    requirePerson,
    runContext,
    shown,
    sweepRequests,
} from "../lib/run";

function approvalLines(
    request: RmRequest,
    entries: readonly ApproveEntry[],
    ctx: RunContext,
    sizes: (number | undefined)[]
) {
    const lines = entries.map(({ wanted }, index) => {
        const bytes = sizes[index];
        const own = loadRmMeasurementOf(request.id, wanted);
        const fresh = own ? freshMeasurement({ requestId: request.id, items: [own] }, wanted) : null;
        const frees = freesNote([{ bytes, freeable: fresh?.freeable }]);
        const size = bytes === undefined ? "" : `  ${formatBytes(bytes)}${frees ? `, ${frees}` : ""}`;

        if (cameBack(wanted)) {
            return `${shown(wanted.path, ctx.cwd)}${size}  (${CAME_BACK_REASON}: ${wanted.stored})`;
        }

        const where = wanted.stored ? ", moved aside" : "";
        return `${shown(wanted.path, ctx.cwd)}${size}  (${wanted.reason}${where})`;
    });

    if (request.reason) {
        lines.unshift(`Why: ${request.reason}`, "");
    }

    return lines;
}

interface RequestsFlags {
    all?: boolean;
    json?: boolean;
    long?: boolean;
    paths?: boolean;
    session?: string;
    agent?: string;
    project?: string;
    older?: number;
    sort?: "age" | "size";
}

function sortOption(value: string): "age" | "size" {
    if (value === "age" || value === "size") {
        return value;
    }

    throw new Error(`--sort takes age or size, not ${value}`);
}

/** The requests the flags pick: the same filters as `tools rm log`, plus an age floor. */
function pickRequests(flags: RequestsFlags, now: Date): RmRequest[] {
    return listRmRequests({ all: flags.all, now }).filter((request) => {
        const caller = request.caller;
        const ageMinutes = (now.getTime() - Date.parse(request.createdAt)) / 60_000;
        return (
            (!flags.session || (caller?.sessionId ?? "").startsWith(flags.session)) &&
            (!flags.agent || (caller?.agent ?? "person") === flags.agent) &&
            (!flags.project || caller?.project === flags.project) &&
            (flags.older === undefined || ageMinutes >= flags.older)
        );
    });
}

/** The size a listing shows for a path: the measurement pass's number, else the one an older aside move recorded. */
function listedSize(request: RmRequest, target: RmRequestTarget): number | undefined {
    return loadRmMeasurementOf(request.id, target)?.bytes ?? target.bytes;
}

function listedFreeable(request: RmRequest, target: RmRequestTarget): number | undefined {
    return loadRmMeasurementOf(request.id, target)?.freeable;
}

const LISTED = { sizeOf: listedSize, freeableOf: listedFreeable };

/** A request as `--json` prints it: each path with its size and, when the pass could tell, what deleting it frees. */
function withSizes(request: RmRequest) {
    return {
        ...request,
        targets: request.targets.map((target) => ({
            ...target,
            bytes: listedSize(request, target),
            freeable: listedFreeable(request, target),
        })),
    };
}

/** Runs `decide` while this process holds request `id`'s decision lock; a busy request prints `busyLine` and returns false. */
export async function underDecisionLock(
    id: string,
    busyLine: (holder: number | null) => string,
    decide: () => Promise<void> | void
): Promise<boolean> {
    const lock = lockRmRequest(id);

    if (!lock.ok) {
        out.println(pc.yellow(busyLine(lock.holder)));
        return false;
    }

    try {
        await decide();
        return true;
    } finally {
        lock.release();
    }
}

/** A request's rows for the approval window, and the paths the rules refuse before any prompt. */
interface PreparedApproval {
    /** The request without the lost copies the run reported (saved so), or as it was when nothing else is left. */
    request: RmRequest;
    /** Paths the rules refuse now: they keep the request pending and the window does not show them. */
    blocked: ApproveEntry[];
    openEntries: ApproveEntry[];
    /** Paths whose aside copy is gone (deleted outside tools rm): neither shown nor blocking, and decided no further. */
    lost: RmRequestTarget[];
    denyOf: ApprovalDenyCheck;
}

/**
 * The rows `request` offers a person, the paths refused before the prompt, and the lost aside copies. Unless `quiet`,
 * each lost copy is printed, logged and dropped from the saved request (the caller holds its lock), so a request whose
 * other paths stay pending reports it once, not at every approval.
 */
function prepareApproval(request: RmRequest, ctx: RunContext, quiet = false): PreparedApproval {
    const lost = request.targets.filter(nothingLeft);
    const rest = request.targets.filter((t) => !lost.includes(t));
    let current = request;

    if (!quiet) {
        reportLostCopies(request, lost, ctx.caller);
        current = dropLostCopies(request, rest);
    }

    // An aside item is approved where it waits (its stored copy); the original path is what gets recorded.
    const entries: ApproveEntry[] = rest.map((t) => ({
        wanted: t,
        target: resolveTarget(t.stored ?? t.path, request.cwd),
    }));
    // A root is trusted, not deleted: only the hard-deny rules apply to it, not the worktree ones.
    const denyOf: ApprovalDenyCheck = request.kind === "root" ? hardDenyReason : approvalDenyReason;
    const refused = entries
        .map((entry) => ({ entry, denied: denyOf(entry.target, ctx.rules) }))
        .filter((refusal) => refusal.denied !== null);

    if (!quiet) {
        for (const { entry, denied } of refused) {
            out.println(pc.red(`refuse ${entry.wanted.path}: ${denied}`));
        }
    }

    const blocked = refused.map((refusal) => refusal.entry);
    return {
        request: current,
        blocked,
        openEntries: entries.filter((entry) => !blocked.includes(entry)),
        lost,
        denyOf,
    };
}

/**
 * The paths of an open request a rule covers now, judged as the session that asked: the listing shows them as
 * closing at the next sweep. It only reads; the sweep (the drainer, `tools rm drain`, `approve`) closes them.
 */
function coverageOf(ctx: RunContext): (request: RmRequest) => Array<{ path: string; rule: string; reason: string }> {
    return (request) => {
        const rules = request.status === "pending" ? requestRuleContext(ctx.base, request) : null;
        return rules
            ? ruleCoverage(request, rules).map(({ target, verdict }) => ({
                  path: target.path,
                  rule: verdict.rule,
                  reason: verdict.reason,
              }))
            : [];
    };
}

/** "asked by session shop-admin", "asked by Codex in shop", "asked by an agent": the window title's who. */
export function askedByLabel(asker: ApprovalAsker | undefined): string {
    if (!asker) {
        return "asked by an agent";
    }

    if (asker.session) {
        return `asked by session ${asker.session}`;
    }

    return asker.project ? `asked by ${asker.agent} in ${asker.project}` : `asked by ${asker.agent}`;
}

/** Why a batch approval leaves `request` out, or null: it takes only open delete requests a window can decide. */
function leftOutReason(request: RmRequest | null, id: string): string | null {
    const rm = toolCommand("rm");

    if (!request) {
        return "no such request";
    }

    if (request.status !== "pending") {
        return `it is ${request.status}`;
    }

    if (request.kind === "root") {
        return `a root request is approved on its own: ${rm} approve ${id}`;
    }

    if (requestLive(request).state === "gone") {
        return `nothing is left to decide: ${rm} prune`;
    }

    const waiting = waitingPutBack(request);
    return waiting.length > 0 ? waitingPutBackLine(request, waiting) : null;
}

/** One stream of row updates for a window that shows the rows of several requests. */
function mergeUpdates(sources: readonly ApprovalUpdates[]): ApprovalUpdates {
    const merged = new ApprovalUpdates();
    Promise.all(
        sources.map(async (source) => {
            for await (const update of source.read()) {
                merged.push(update);
            }
        })
    )
        .catch((error: unknown) => logger.warn({ error }, "rm: merging the batch window's row updates failed"))
        .finally(() => merged.close());
    return merged;
}

/** A request of a batch approval, the rows the window shows for it, and its in-place rows an earlier part shows. */
interface BatchPart {
    request: RmRequest;
    rows: ApproveEntry[];
    /** Decided by the earlier part's row: approved through the shared-path settle, denied or unticked here. */
    shared: ApproveEntry[];
}

/** The person check and the background drain of a batch approval; tests replace them. */
export interface BatchDeps {
    ask: typeof requirePerson;
    kickDrainer: (config: RunContext["config"]) => void;
}

/**
 * The approval's sweep of one request before any window opens: a path a rule covers now goes to the trash, and the
 * drainer starts for that batch here, because a request the sweep closes never reaches `applyApprovalAnswer` (the
 * other start), and a person may still deny the rest.
 */
function sweepBeforeApproval(id: string, ctx: RunContext, kick: (config: RunContext["config"]) => void): RmSweepResult {
    const swept = sweepRequests(ctx, { ids: [id] });

    if (swept.ruled.some((close) => close.ruled.some((entry) => entry.batchId !== undefined))) {
        kick(ctx.config);
    }

    return swept;
}

/** The same path as a row key: an aside copy and an in-place path of one name are different objects. */
function rowKey(target: RmRequestTarget): string {
    return `${target.path}\u0000${target.stored ?? ""}`;
}

/** What the batch approval read before its window opened. */
interface BatchRead {
    parts: BatchPart[];
    /** Requests with nothing left but lost aside copies: closed as gone here, never a failure. */
    closedLost: number;
    /** Requests the sweep before the window closed (a rule decided every path, or nothing was left): done, too. */
    swept: number;
}

/** Locks each of `ids` for the whole call (one open in another window is left out), oldest request first. */
function lockBatch(ids: readonly string[], releases: Array<() => void>): string[] {
    const locked: string[] = [];

    for (const id of [...new Set(ids)].sort()) {
        const lock = lockRmRequest(id);

        if (!lock.ok) {
            const holder = lock.holder ? ` (pid ${lock.holder})` : "";
            out.println(pc.yellow(`left out ${id}: it is open in an approval window${holder}`));
            continue;
        }

        releases.push(lock.release);
        locked.push(id);
    }

    // Request order, then the id: when two requests name one path, the older one is shown first.
    const order = new Map(locked.map((id) => [id, `${loadRmRequest(id)?.createdAt ?? ""}\u0000${id}`]));
    return locked.sort((a, b) => ((order.get(a) ?? "") < (order.get(b) ?? "") ? -1 : 1));
}

/**
 * Reads the requests of the batch window in order, each through the checks a single approval makes. Every row is a
 * row of the window: an in-place path that two requests name is one row (the older request owns it), and an aside
 * copy is a row of its own beside any other row of its path, because the window answers by where each row is now.
 */
function readBatch(ids: readonly string[], ctx: RunContext, kick: BatchDeps["kickDrainer"]): BatchRead {
    const read: BatchRead = { parts: [], closedLost: 0, swept: 0 };
    const inPlaceOwner = new Map<string, string>();

    for (const id of ids) {
        // A path a rule covers now is decided by it, never shown to the person (the lock is this process's).
        const swept = sweepBeforeApproval(id, ctx, kick);
        const request = loadRmRequest(id);

        if (swept.ruled.some((close) => close.closed) || swept.gone.includes(id)) {
            read.swept++;
            continue;
        }

        const why = leftOutReason(request, id);

        if (why || !request) {
            out.println(pc.yellow(`left out ${id}: ${why ?? "no such request"}`));
            continue;
        }

        const { request: current, openEntries, blocked } = prepareApproval(request, ctx);

        if (openEntries.length === 0 && blocked.length === 0) {
            closeAllLost(request, ctx.caller);
            read.closedLost++;
            continue;
        }

        const rows = openEntries.filter((entry) => entry.wanted.stored || !inPlaceOwner.has(entry.wanted.path));
        const shared = openEntries.filter((entry) => !rows.includes(entry));

        for (const { wanted } of rows) {
            if (!wanted.stored) {
                inPlaceOwner.set(wanted.path, id);
            }
        }

        read.parts.push({ request: current, rows, shared });
    }

    return read;
}

/**
 * Opens one window and one person check for the rows of `parts`, then does what the person answered for each part.
 * Null when no part has a row to show: nothing opens.
 */
async function decideBatch(
    parts: readonly BatchPart[],
    ctx: RunContext,
    deps: BatchDeps
): Promise<PersonAnswer | null> {
    const shown = parts.filter((part) => part.rows.length > 0);

    if (shown.length === 0) {
        return null;
    }

    const measuring = new AbortController();
    const perPart = shown.map((part) => approvalRows(part.request, part.rows, { signal: measuring.signal }));
    const items = perPart.flatMap((rows) => rows.items);
    const sessions = new Set(shown.map((part) => part.request.caller?.sessionId ?? null));
    const askedAt = shown.map((part) => part.request.createdAt).sort()[0];
    const lines = shown.flatMap((part, index) => {
        const caller = part.request.caller;
        const who = caller?.sessionTitle ?? caller?.project ?? caller?.agent ?? "a person";
        const sizes = (perPart[index]?.items ?? []).map((item) => item.bytes);
        return [
            `${part.request.id} · ${who} · ${formatCount(part.rows.length, "item")}`,
            ...approvalLines(part.request, part.rows, ctx, sizes).map((line) => `  ${line}`),
        ];
    });
    const counted = `${formatCount(items.length, "item")} from ${formatCount(shown.length, "request")}`;
    out.println(pc.dim(`Opening the approval window for ${counted}…`));
    const answer = await deps
        .ask(ctx, {
            title: `Delete ${counted}?`,
            lines,
            code: reserveRmRequestId(),
            request: {
                id: null,
                kind: "delete",
                why: null,
                cwd: ctx.cwd,
                graceMinutes: RM_APPROVED_TRASH_MINUTES,
                askedAt,
                asker: sessions.size === 1 ? approvalAsker(shown[0]?.request.caller) : undefined,
                items,
            },
            updates: mergeUpdates(perPart.map((rows) => rows.updates)),
        })
        .finally(() => measuring.abort());

    // Every part, also one whose rows are all shared: a Deny or an unticked shared row must reach it too.
    for (const part of parts) {
        // An earlier request's approval may have decided a path of this one (the shared-path settle): read it
        // again, and decide only the rows the window showed for it, its own or the earlier part's.
        const fresh = loadRmRequest(part.request.id);

        if (fresh?.status !== "pending") {
            continue;
        }

        const again = prepareApproval(fresh, ctx, true);
        // Each row keeps the identity pinned BEFORE the window opened: the checks after the wait (and the
        // verified rename) compare against what the person was shown, so a path swapped meanwhile is refused.
        const pinned = new Map([...part.rows, ...part.shared].map((entry) => [rowKey(entry.wanted), entry.target]));
        const openEntries = again.openEntries.flatMap((entry) => {
            const target = pinned.get(rowKey(entry.wanted));
            return target ? [{ wanted: entry.wanted, target }] : [];
        });
        const notShown = again.openEntries.filter((entry) => !pinned.has(rowKey(entry.wanted)));

        if (openEntries.length === 0) {
            continue;
        }

        try {
            applyApprovalAnswer({
                ctx,
                request: fresh,
                openEntries,
                blocked: [...again.blocked, ...notShown],
                answer,
                selection: answer.choices,
                denyOf: again.denyOf,
                kickDrainer: deps.kickDrainer,
            });
        } catch (error) {
            // The person answered for every request in the window: one that fails must not leave the later ones
            // undecided (2026-11-05 15:14, an EACCES in m888au ended the run with requests still to go).
            logger.warn({ id: fresh.id, error }, "rm: one approval of a window failed");
            const message = error instanceof Error ? error.message : String(error);
            out.println(
                pc.red(
                    `request ${fresh.id} failed: ${message}; approve it again: ${toolCommand("rm")} approve ${fresh.id}`
                )
            );
            process.exitCode = 1;
        }
    }

    return answer;
}

/**
 * `tools rm approve <id> <id> ...`: one window and one person check for the rows of several requests. The set is
 * fixed when every lock is held, so a request made while the window is open never rides along. An in-place path
 * that two requests name is one row: the older request owns it, an approval reaches the other through the
 * shared-path settle, and a Deny or an unticked row denies the path in every request that names it. An aside copy is
 * its own row beside any other row of its path (two requests' copies of one folder), and the answer names each ticked
 * row by where it is now. When the window gets no answer, the requests it showed are named with the command that
 * approves them, and the exit code is 1.
 */
export async function approveMany(
    ids: readonly string[],
    ctx: RunContext,
    deps: Partial<BatchDeps> = {}
): Promise<void> {
    const batchDeps: BatchDeps = { ask: deps.ask ?? requirePerson, kickDrainer: deps.kickDrainer ?? kickDrainer };
    const releases: Array<() => void> = [];

    try {
        const read = readBatch(lockBatch(ids, releases), ctx, batchDeps.kickDrainer);
        const answer = await decideBatch(read.parts, ctx, batchDeps);

        // Requests closed before the window (lost copies, or the sweep's rule or gone close): done, not a failure.
        if (answer === null && read.closedLost + read.swept === 0) {
            out.println(pc.red("Nothing to approve."));
            process.exitCode = 1;
            return;
        }

        // A window the person did not answer decided nothing: every request it showed still waits.
        const waiting =
            answer && !answer.approved && !answer.deniedByPerson ? read.parts.map((part) => part.request.id) : [];

        if (waiting.length > 0) {
            out.println(
                pc.yellow(
                    `${formatCount(waiting.length, "request")} still ${waiting.length === 1 ? "waits" : "wait"}: ${toolCommand("rm approve", ...waiting)}`
                )
            );
            process.exitCode = 1;
        }
    } finally {
        for (const release of releases) {
            release();
        }
    }
}

/** The requests of this very session, which it may deny without a person (`mayDenyRmRequest` for an agent). */
function ownSession(request: RmRequest, caller: RunContext["caller"]): boolean {
    return (
        caller.sessionId !== null &&
        request.caller?.agent === caller.agent &&
        request.caller?.sessionId === caller.sessionId
    );
}

/**
 * The picker's deny: the caller's own requests go at once, the other sessions' after ONE person check, and each deny
 * records how the person answered (`touch-id`, `dialog`), so the asking agent reads it as the person's answer.
 */
export async function denyPicked(
    ids: readonly string[],
    ctx: RunContext,
    deps: { ask?: typeof requirePerson; note?: () => Promise<string> } = {}
): Promise<void> {
    const ask = deps.ask ?? requirePerson;
    const note = deps.note ?? (() => p.text({ message: "A note for the asking agent (optional, Enter for none)" }));
    const releases: Array<() => void> = [];

    try {
        const requests: RmRequest[] = [];

        for (const id of [...new Set(ids)].sort()) {
            const lock = lockRmRequest(id);

            if (!lock.ok) {
                out.println(pc.yellow(`left out ${id}: it is open in an approval window`));
                continue;
            }

            releases.push(lock.release);
            const request = loadRmRequest(id);

            if (request?.status !== "pending") {
                out.println(pc.yellow(`left out ${id}: ${request ? `it is ${request.status}` : "no such request"}`));
                continue;
            }

            requests.push(request);
        }

        const own = requests.filter((request) => ownSession(request, ctx.caller));
        const others = requests.filter((request) => !own.includes(request));

        for (const request of own) {
            const outcome = denyRequest(request, { caller: ctx.caller, via: "cli" });
            printDenyOutcome(request.id, outcome, `Request ${request.id} denied.`);
        }

        if (others.length === 0) {
            return;
        }

        let typed: string;

        try {
            typed = (await note()).trim();
        } catch (error) {
            logger.debug({ error }, "rm: the deny note was cancelled");
            out.println("Nothing done.");
            return;
        }

        const answer = await ask(ctx, {
            title: `Deny ${formatCount(others.length, "request")} from other sessions?`,
            lines: others.flatMap((request) => [
                `${request.id} · ${request.caller?.sessionTitle ?? request.caller?.agent ?? "a person"}`,
                ...request.targets.map((target) => `  ${target.path}`),
            ]),
            code: reserveRmRequestId(),
        });

        if (!answer.approved) {
            return;
        }

        for (const request of others) {
            const outcome = denyRequest(request, { caller: ctx.caller, via: answer.via, note: typed || null });
            printDenyOutcome(request.id, outcome, `Request ${request.id} denied.`);
        }
    } finally {
        for (const release of releases) {
            release();
        }
    }
}

/** The picker's close: the ticked requests nothing is left of become `gone`, as prune closes them; nothing moves. */
function closePicked(ids: readonly string[], ctx: RunContext): void {
    const now = new Date();

    for (const id of ids) {
        const update = updateRmRequest(id, (fresh) =>
            pruneReason(fresh, now) === "gone"
                ? { ...fresh, status: "gone", decidedAt: now.toISOString(), decidedVia: "person" }
                : null
        );

        if (update.kind === "saved") {
            appendRmLedger({ action: "close", requestId: id, reason: "gone", caller: ctx.caller });
            out.println(`closed ${pc.bold(id)}: gone`);
        } else {
            out.println(
                pc.yellow(
                    `left ${id}: ${update.kind === "busy" ? "open in an approval window" : "something is still there to decide"}`
                )
            );
        }
    }
}

type PickerAction = "approve" | "deny" | "close" | "cancel";

const PICKER_ACTIONS: Record<
    PickerAction,
    { label: string; run: (ids: string[], ctx: RunContext) => Promise<void> | void }
> = {
    approve: { label: "Approve the ticked ones (one window)", run: (ids, ctx) => approveMany(ids, ctx) },
    deny: { label: "Deny the ticked ones", run: denyPicked },
    close: { label: "Close the ticked gone ones (nothing moves)", run: closePicked },
    cancel: { label: "Cancel", run: () => out.println("Nothing done.") },
};

function isPickerAction(value: unknown): value is PickerAction {
    return typeof value === "string" && value in PICKER_ACTIONS;
}

/** Who asked, for the focused row of the picker: the session's title and id, or a person at a terminal. */
function askerHint(caller: RmCaller | null): string {
    if (!caller?.sessionId) {
        return "asked by a person at a terminal";
    }

    const title = caller.sessionTitle ? `"${caller.sessionTitle}"` : "an untitled session";
    return `asked by ${title} (session ${caller.sessionId.slice(0, 8)}${caller.project ? `, ${caller.project}` : ""})`;
}

/** `tools rm approve` with no id, for a person at a terminal: tick requests, then pick what happens to them. */
async function pickAndDecide(ctx: RunContext): Promise<void> {
    const requests = listRmRequests();

    if (requests.length === 0) {
        out.println("No pending requests.");
        return;
    }

    const now = new Date();
    const views = buildRequestViews(requests, LISTED).sort(
        (a, b) =>
            (a.request.caller?.sessionId ?? "").localeCompare(b.request.caller?.sessionId ?? "") ||
            a.request.createdAt.localeCompare(b.request.createdAt)
    );
    let ticked: string[];
    let action: unknown;
    const columns = process.stdout.columns || 100;

    for (const line of renderPickerLegend(views)) {
        out.println(pc.dim(line));
    }

    try {
        ticked = (
            await p.multiselect({
                message: "Which requests?",
                options: views.map((view) => ({
                    value: view.request.id,
                    label: renderPickerRow({ view, now, columns }),
                    hint: askerHint(view.request.caller),
                })),
                required: false,
            })
        ).map(String);

        if (ticked.length === 0) {
            out.println("Nothing ticked.");
            return;
        }

        action = await p.select({
            message: `What happens to the ${formatCount(ticked.length, "ticked request")}?`,
            options: Object.entries(PICKER_ACTIONS).map(([value, { label }]) => ({ value, label })),
        });
    } catch (error) {
        logger.debug({ error }, "rm: the request picker was cancelled");
        out.println("Nothing done.");
        return;
    }

    if (isPickerAction(action)) {
        await PICKER_ACTIONS[action].run(ticked, ctx);
    }
}

/** The person check `ask` runs: `deps` (the real ones unless a test says) with no typed code, since an agent ran it. */
function dialogOnly(deps: ApprovalDeps = DEFAULT_APPROVAL_DEPS): ApprovalDeps {
    return { ...deps, interactive: () => false };
}

/** The line an agent passes on when only the person can open the request. */
function handOver(id: string): string {
    return `hand the user \`! ${toolCommand("rm")} approve ${id}\``;
}

/** The bytes a request's rows would show (saved sizes, else the size its aside move measured), and how many are unknown. */
function requestBytes(request: RmRequest, entries: readonly ApproveEntry[]): { bytes: number; unknown: number } {
    const saved = savedSizes(request, entries);
    let bytes = 0;
    let unknown = 0;

    for (const { wanted, target } of entries) {
        const size = target.kind === "missing" ? 0 : (saved.get(wanted.path) ?? wanted.bytes);

        if (size === undefined) {
            unknown++;
        }

        bytes += size ?? 0;
    }

    return { bytes, unknown };
}

/**
 * `tools rm ask <id>`: an agent opens the person's approval window for its delete request, through the same steps
 * `approve` takes (the sweep, the refusals, the recheck, the deny and the ledger are one copy, `decideOne`). It never
 * approves by itself: the person check takes the window or the platform's dialog, never a typed code, and the window
 * arms Touch ID only after a click. A request under `notify.askMinMB` opens nothing, and neither does a system with no
 * window and no dialog program: the agent hands the person approve.
 */
export async function askForApproval(
    id: string,
    ctx: RunContext,
    deps: { confirm?: ApprovalDeps; kickDrainer?: (config: RunContext["config"]) => void } = {}
): Promise<void> {
    await underDecisionLock(
        id,
        (holder) =>
            `Request ${id} is open in an approval window${holder ? ` (pid ${holder})` : ""}. The user answers that window.`,
        () => decideOne(id, ctx, { through: "ask", confirm: deps.confirm, kickDrainer: deps.kickDrainer })
    );
}

/** `tools rm approve <id>`: shows the request to a person and does what they picked; the caller holds its lock. */
async function approveOne(id: string, ctx: RunContext): Promise<void> {
    await decideOne(id, ctx, { through: "approve" });
}

/** One request through the person check: `approve` (a person ran it) or `ask` (an agent opened the window). */
async function decideOne(
    id: string,
    ctx: RunContext,
    options: {
        through: "approve" | "ask";
        confirm?: ApprovalDeps;
        kickDrainer?: (config: RunContext["config"]) => void;
    }
): Promise<void> {
    const ask = options.through === "ask";
    const kick = options.kickDrainer ?? kickDrainer;
    // A path a rule covers now is decided by it before any window opens; a request it closes needs no person.
    const swept = sweepBeforeApproval(id, ctx, kick);

    if (swept.ruled.some((close) => close.closed) || swept.gone.includes(id)) {
        return;
    }

    const request = loadRmRequest(id);

    if (!request || request.status !== "pending") {
        out.println(pc.red(request ? `Request ${id} is ${request.status}.` : `No request ${id}.`));
        process.exitCode = 1;
        return;
    }

    if (requestLive(request).state === "gone") {
        out.println(
            `Nothing left to decide: request ${id} is gone (its paths were moved or deleted). Close it: ${toolCommand("rm")} prune`
        );
        return;
    }

    // A path the person already denied whose aside copy could not go home waits for a deny, not a second
    // approval; a path that was blocked or changed while they decided can be approved again. A path that came back
    // beside its copy can never go home, so approving (which deletes only the copy) is the one way forward, and a
    // lost copy is reported and closed below like any other.
    const waiting = waitingPutBack(request);

    if (waiting.length > 0) {
        out.println(pc.red(`Request ${id}: ${waitingPutBackLine(request, waiting)}.`));
        process.exitCode = 1;
        return;
    }

    if (ask && request.kind === "root") {
        out.println(`Request ${id} asks to trust a folder, which only the user opens: ${handOver(id)}`);
        process.exitCode = 1;
        return;
    }

    const prepared = prepareApproval(request, ctx);
    const { openEntries } = prepared;

    if (openEntries.length === 0 && prepared.blocked.length === 0) {
        closeAllLost(request, ctx.caller);
        return;
    }

    if (openEntries.length === 0) {
        out.println(pc.red(`Nothing to approve in ${id}: every path was refused above.`));
        process.exitCode = 1;
        return;
    }

    if (ask) {
        const gate = ctx.base.notify.askMinMB;
        const { bytes, unknown } = requestBytes(request, openEntries);

        if (bytes < gate * 1024 * 1024) {
            const counted =
                unknown > 0
                    ? ` (${formatCount(unknown, "size")} not measured yet ${unknown === 1 ? "counts" : "count"} as 0)`
                    : "";
            outputAgentInstructions({
                text: `Request ${id} is ${formatBytes(bytes)}${counted}, under the ${gate} MB set for agents: ${handOver(id)}`,
                severity: "warning",
                stop: false,
            });
            process.exitCode = 1;
            return;
        }
    }

    // The window opens now; the sizes not saved yet follow into it as they are measured.
    const measuring = new AbortController();
    const rows = approvalRows(request, openEntries, { signal: measuring.signal });
    const info = approvalRequestInfo(request, rows.items);
    const who = askedByLabel(info.asker);
    const verb =
        request.kind === "delete"
            ? `Delete ${openEntries.length === 1 ? "1 item" : `${openEntries.length} items`}`
            : `Trust ${shown(openEntries[0]?.target.path ?? "", ctx.cwd)}`;
    out.println(pc.dim(`Opening the approval window for ${id} (${formatCount(openEntries.length, "item")})…`));
    const confirm = ask ? dialogOnly(options.confirm) : options.confirm;
    const answer = await requirePerson(
        ctx,
        {
            title: `${verb} ${who}?`,
            lines: approvalLines(
                request,
                openEntries,
                ctx,
                rows.items.map((item) => item.bytes)
            ),
            code: id,
            request: info,
            remember: rememberOptions(request.kind, request.caller),
            updates: rows.updates,
            ...(ask ? { openedBy: "ask" as const } : {}),
        },
        confirm ? { deps: confirm } : {}
    ).finally(() => measuring.abort());

    if (ask && !answer.approved && !answer.deniedByPerson) {
        out.println(`Hand the user: ! ${toolCommand("rm")} approve ${id}`);
        process.exitCode = 1;
    }
    applyApprovalAnswer({
        ctx,
        request: prepared.request,
        openEntries,
        blocked: prepared.blocked,
        answer,
        selection: answer.choices,
        denyOf: prepared.denyOf,
        kickDrainer: kick,
    });
}

/** `tools rm deny <id>`: closes a request and puts its aside copies back; the caller holds its lock. */
function denyOne(id: string, ctx: RunContext): void {
    const request = loadRmRequest(id);

    if (!request || request.status !== "pending") {
        out.println(pc.red(request ? `Request ${id} is ${request.status}.` : `No request ${id}.`));
        process.exitCode = 1;
        return;
    }

    if (!mayDenyRmRequest(request, ctx.caller)) {
        out.println(pc.red(`Request ${id} belongs to another session: only the user may deny it.`));
        process.exitCode = 1;
        return;
    }

    // Nothing is left to put back: close it the way prune does, as gone, not as a deny.
    if (requestLive(request).state === "gone") {
        const update = updateRmRequest(id, (fresh) =>
            fresh.status === "pending"
                ? { ...fresh, status: "gone", decidedAt: new Date().toISOString(), decidedVia: "cli" }
                : null
        );

        if (update.kind !== "saved") {
            out.println(pc.red(`Request ${id} could not be closed (${update.kind}).`));
            process.exitCode = 1;
            return;
        }

        appendRmLedger({ action: "close", requestId: id, reason: "gone", caller: ctx.caller });
        out.println(`Request ${id} closed: nothing was left.`);
        process.exitCode = 0;
        return;
    }

    const outcome = denyRequest(request, { caller: ctx.caller, via: "cli" });
    printDenyOutcome(id, outcome, `Request ${id} closed.`);
    process.exitCode = outcome.waiting.length > 0 ? 1 : 0;
}

export function registerRequestCommands(program: Command): void {
    program
        .command("requests")
        .description("the requests agents made for the user to confirm")
        .argument("[id]", "one request in full: every path, its stored copy, its reason and the decision so far")
        .option("--all", "also approved, denied, expired and gone ones")
        .option("--json", "print the saved requests as JSON")
        .option("--long", "the full form of every listed request")
        .option("--paths", "one row per path")
        .option("--session <id>", "a session id or its prefix")
        .option("--agent <name>", "claude-code, codex, grok, copilot, or person")
        .option("--project <name>", "the project folder name")
        .option("--older <duration>", "only requests older than 30m, 2h, 1d, ...", minutesOption)
        .option("--sort <key>", "a flat list by age or size instead of groups per session", sortOption)
        .action((id: string | undefined, flags: RequestsFlags) => {
            const ctx = runContext();
            const now = new Date();

            if (id) {
                const request = loadRmRequest(id);

                if (!request) {
                    out.println(pc.red(`No request ${id}.`));
                    process.exitCode = 1;
                    return;
                }

                if (flags.json) {
                    out.result(withSizes(request));
                    return;
                }

                const [view] = buildRequestViews([request], { ...LISTED, coverage: coverageOf(ctx) });
                out.println(view ? renderRequestDetail(view, now).join("\n") : "");
                return;
            }

            const requests = pickRequests(flags, now);

            if (flags.json) {
                out.result(requests.map(withSizes));
                return;
            }

            if (requests.length === 0) {
                out.println(flags.all ? "No requests." : "No pending requests.");
                return;
            }

            const views = buildRequestViews(requests, { ...LISTED, coverage: coverageOf(ctx) });

            if (flags.long) {
                out.println(views.map((view) => renderRequestDetail(view, now).join("\n")).join("\n\n"));
                return;
            }

            out.println(
                renderRequestList(views, { now, caller: ctx.caller, sort: flags.sort, paths: flags.paths }).join("\n")
            );
        });

    program
        .command("request-root")
        .description("ask the user to trust a folder: an agent may then delete anything inside it")
        .argument("<dir>", "the folder")
        .requiredOption("--reason <text>", "why the agent needs it")
        .action((dir: string, flags: { reason: string }) => {
            const ctx = runContext();
            const target = resolveTarget(dir, ctx.cwd);
            const denied = hardDenyReason(target, ctx.rules);

            if (target.kind !== "dir" || denied) {
                out.println(pc.red(`Cannot be a root: ${denied ?? "not a folder"}.`));
                process.exitCode = 1;
                return;
            }

            const request = createRmRequest({
                kind: "root",
                caller: ctx.caller,
                cwd: ctx.cwd,
                reason: flags.reason,
                targets: [{ path: target.canonical, kind: "dir", rule: "root", reason: "trust this folder" }],
            });
            printRequestHint(request.id, 1);
            process.exitCode = 3;
        });

    program
        .command("approve")
        .description(
            "confirm an agent's request (a person only: Touch ID through GenesisTools.app, a typed code, or a dialog)"
        )
        .argument("[ids...]", "request ids: one window for all of them; none: a picker on a terminal")
        .option("--session <id>", "also every pending request of this session (an id or its prefix)")
        .option("--older <duration>", "also every pending request older than 30m, 2h, 1d, ...", minutesOption)
        .action(async (ids: string[], flags: { session?: string; older?: number }) => {
            const ctx = runContext();
            recoverAsideJournals();
            const filtered = flags.session !== undefined || flags.older !== undefined;
            const matched = filtered ? pickRequests({ session: flags.session, older: flags.older }, new Date()) : [];
            const chosen = [...new Set([...ids, ...matched.map((request) => request.id)])];
            const [only] = chosen;

            if (chosen.length === 1 && only) {
                await underDecisionLock(
                    only,
                    (holder) =>
                        `Request ${only} is open in an approval window${holder ? ` (pid ${holder})` : ""}. Answer that window.`,
                    () => approveOne(only, ctx)
                );
                return;
            }

            if (chosen.length > 1) {
                await approveMany(chosen, ctx);
                return;
            }

            if (filtered) {
                out.println("No pending request matches.");
                process.exitCode = 1;
                return;
            }

            if (isInteractive() && !ctx.caller.isInAgent) {
                await pickAndDecide(ctx);
                return;
            }

            out.println(`Name the request ids, or run ${toolCommand("rm")} approve in a terminal for the picker.`);
            process.exitCode = 1;
        });

    program
        .command("ask")
        .description(
            "open the user's approval window for a delete request (an agent's verb: it never approves by itself; " +
                "run it in the background, the window waits up to 180 s)"
        )
        .argument("<id>", "the request id")
        .action(async (id: string) => {
            const ctx = runContext();
            recoverAsideJournals();
            await askForApproval(id, ctx);
        });

    program
        .command("measure")
        .description(
            `measure a delete request's paths and save the sizes with it (${toolCommand("rm")} starts this in the background)`
        )
        .argument("<ids...>", "request ids, measured one after another")
        .action(async (ids: string[]) => {
            for (const id of ids) {
                const result = await measureRmRequest(id, {
                    freeable: (location, signal) => measureFreeable(location, { signal }),
                });
                out.println(
                    result.busy
                        ? `Request ${id} is measured by another run.`
                        : `Measured ${formatCount(result.measured, "path")} of request ${id}; ${result.fresh} ${result.fresh === 1 ? "was" : "were"} still fresh.`
                );
            }
        });

    program
        .command("deny")
        .description("close a request without doing it (an agent may cancel its own)")
        .argument("<id>", "the request id")
        .action(async (id: string) => {
            const ctx = runContext();
            recoverAsideJournals();
            const done = await underDecisionLock(
                id,
                (holder) => `Request ${id} is being decided in another window${holder ? ` (pid ${holder})` : ""}.`,
                () => denyOne(id, ctx)
            );

            if (!done) {
                process.exitCode = 1;
            }
        });

    program
        .command("prune")
        .description("close the requests nobody can decide: every path gone, or in place past 24 h (moves no file)")
        .option("-n, --dry-run", "list what would close")
        .option("--json", "print as JSON")
        .action((flags: { dryRun?: boolean; json?: boolean }) => {
            const ctx = runContext();

            // A dry run never writes: the recovery saves requests and removes aside journals.
            if (!flags.dryRun) {
                recoverAsideJournals();
            }

            const result = pruneRmRequests({ dryRun: flags.dryRun, caller: ctx.caller });

            if (flags.json) {
                out.result(result);
                return;
            }

            for (const closed of result.closed) {
                out.println(`${flags.dryRun ? "would close" : "closed"} ${pc.bold(closed.id)}: ${closed.status}`);
            }

            for (const id of result.busy) {
                out.println(pc.yellow(`left ${id}: it is open in an approval window`));
            }

            if (result.closed.length === 0 && result.busy.length === 0) {
                out.println("Nothing to close.");
            }
        });
}
