import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DarwinKit, ReminderInfo, ReminderListInfo } from "@genesiscz/darwinkit";
import { DarwinKitError, ReminderPriority } from "@genesiscz/darwinkit";
import { isInteractive } from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import {
    closeDarwinKit,
    closeDarwinKitWhenIdle,
    getDarwinKit,
    leaseDarwinKit,
    shouldAnnounceAccessPrompt,
    translateDarwinKitAccessError,
} from "./darwinkit";
import { describeResponsibleIdentity } from "./genesis-app";

export type { ReminderInfo, ReminderListInfo };
export { ReminderPriority };

export function todoPriorityToApple(priority: "critical" | "high" | "medium" | "low"): number {
    return ReminderPriority[priority === "critical" ? "high" : priority];
}

const PROCESS_START_MS = Date.now();
const DIAGNOSTIC_DIR = join(homedir(), "Library/Logs/DiagnosticReports");
const STDERR_BUFFER_LINES = 50;

function resolveDefaultTimeoutMs(): number {
    const raw = String(env.device.getDarwinKitTimeoutMs());

    if (!raw) {
        return 10_000;
    }

    const parsed = Number.parseInt(raw, 10);

    if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
    }

    return 10_000;
}

interface DarwinkitDiagnostics {
    reportPath?: string;
    stderrTail?: string;
}

export class DarwinkitTimeoutError extends Error {
    readonly name = "DarwinkitTimeoutError";
    readonly operation: string;
    readonly timeoutMs: number;
    readonly diagnostics: DarwinkitDiagnostics;

    constructor(operation: string, timeoutMs: number, diagnostics: DarwinkitDiagnostics) {
        super(buildErrorMessage(`darwinkit ${operation} timed out after ${timeoutMs}ms`, diagnostics));
        this.operation = operation;
        this.timeoutMs = timeoutMs;
        this.diagnostics = diagnostics;
    }
}

export class DarwinkitCrashError extends Error {
    readonly name = "DarwinkitCrashError";
    readonly operation: string;
    readonly exitCode: number | null;
    readonly diagnostics: DarwinkitDiagnostics;

    constructor(operation: string, exitCode: number | null, diagnostics: DarwinkitDiagnostics) {
        const codeLabel = exitCode === null ? "unknown" : String(exitCode);
        super(buildErrorMessage(`darwinkit child died during ${operation} (exit=${codeLabel})`, diagnostics));
        this.operation = operation;
        this.exitCode = exitCode;
        this.diagnostics = diagnostics;
    }
}

function buildErrorMessage(prefix: string, d: DarwinkitDiagnostics): string {
    const parts = [prefix];

    if (d.reportPath) {
        parts.push(`crash report: ${d.reportPath}`);
    }

    if (d.stderrTail) {
        parts.push(`stderr (last lines):\n${d.stderrTail}`);
    }

    return parts.join("\n");
}

function findRecentDiagnosticReport(): string | undefined {
    if (!existsSync(DIAGNOSTIC_DIR)) {
        return undefined;
    }

    try {
        const entries = readdirSync(DIAGNOSTIC_DIR);
        const candidates: { path: string; mtimeMs: number }[] = [];

        for (const name of entries) {
            if (!name.startsWith("darwinkit-") || !name.endsWith(".ips")) {
                continue;
            }

            const full = join(DIAGNOSTIC_DIR, name);
            const stat = statSync(full);

            if (stat.mtimeMs >= PROCESS_START_MS) {
                candidates.push({ path: full, mtimeMs: stat.mtimeMs });
            }
        }

        if (candidates.length === 0) {
            return undefined;
        }

        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return candidates[0].path;
    } catch (error) {
        logger.warn({ error }, "Failed to scan DiagnosticReports for darwinkit crash");
        return undefined;
    }
}

interface InternalChild {
    pid: number | null;
    stderr: NodeJS.ReadableStream | null;
}

/**
 * Reaches into @genesiscz/darwinkit private internals to get the child PID + stderr.
 * The package's transport layer drops stderr (`stderr.on('data', ()=>{})`) and keeps
 * the ChildProcess private. EventEmitter allows multiple 'data' listeners, so attaching
 * our own does not fight the package's no-op listener. Falls back to null if the package
 * shape changes; callers degrade to closeDarwinKit() + diagnostic-report-only error context.
 */
function getInternalChild(dk: DarwinKit): InternalChild | null {
    try {
        const internal = dk as unknown as {
            transport?: { process?: { pid?: number; stderr?: NodeJS.ReadableStream | null } | null };
        };
        const proc = internal.transport?.process;

        if (!proc) {
            return null;
        }

        return {
            pid: typeof proc.pid === "number" ? proc.pid : null,
            stderr: proc.stderr ?? null,
        };
    } catch {
        return null;
    }
}

const stderrTails = new WeakMap<DarwinKit, string[]>();
const wiredClients = new WeakSet<DarwinKit>();

function ensureStderrCapture(dk: DarwinKit): void {
    if (wiredClients.has(dk)) {
        return;
    }

    const child = getInternalChild(dk);

    if (!child?.stderr) {
        return;
    }

    const buffer: string[] = [];
    stderrTails.set(dk, buffer);
    let pending = "";

    child.stderr.on("data", (chunk: Buffer | string) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";

        for (const line of lines) {
            buffer.push(line);

            while (buffer.length > STDERR_BUFFER_LINES) {
                buffer.shift();
            }
        }
    });

    wiredClients.add(dk);
}

function readStderrTail(dk: DarwinKit): string | undefined {
    const buf = stderrTails.get(dk);

    if (!buf || buf.length === 0) {
        return undefined;
    }

    return buf.join("\n");
}

function killChild(dk: DarwinKit): void {
    const child = getInternalChild(dk);

    if (child?.pid && child.pid > 0) {
        try {
            // pid-verified: child.pid from a handle held in this scope; a handle cannot be recycled
            process.kill(child.pid, "SIGKILL");
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;

            if (code !== "ESRCH") {
                logger.warn({ error, pid: child.pid }, "Failed to SIGKILL darwinkit child");
            }
        }
    }

    closeDarwinKit();
}

interface GuardOptions {
    timeoutMs?: number;
}

/**
 * Wraps a DarwinKit call with:
 *  - per-request timeout (default 10s, overridable via DARWINKIT_TIMEOUT_MS or options)
 *  - disconnect/error detection that rejects in-flight requests with DarwinkitCrashError
 *    instead of waiting for the package's reconnect retries (which can wedge for seconds)
 *  - diagnostic-report capture (~/Library/Logs/DiagnosticReports/darwinkit-*.ips since
 *    process start) and stderr tail attached to the resulting error
 *
 * Concurrency note: each `tools` invocation is its own process with its own DarwinKit
 * child — the 6-parallel-todos scenario is 6 separate children, no shared pipe. Within
 * one process, @genesiscz/darwinkit serializes JSON-RPC requests internally via per-id
 * routing, so we don't add an explicit serialization layer on top.
 */
export async function runDarwinkitGuarded<T>(
    dk: DarwinKit,
    operation: string,
    fn: (client: DarwinKit) => Promise<T>,
    options?: GuardOptions
): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? resolveDefaultTimeoutMs();
    // Every reminders call goes through here, so this is where the shared client is
    // held. `requestAccess` retires the client it spawned, and without a lease that
    // close rejected a list or a write another caller still had in flight.
    const releaseLease = leaseDarwinKit();

    await dk.connect().catch(() => {
        // connection errors will surface via fn() below
    });

    ensureStderrCapture(dk);

    let timer: ReturnType<typeof setTimeout> | null = null;
    type Unsubscribe = () => void;
    const unsubscribers: Unsubscribe[] = [];

    const guardedPromise = new Promise<T>((resolve, reject) => {
        let settled = false;

        const settleReject = (err: Error) => {
            if (settled) {
                return;
            }

            settled = true;
            reject(err);
        };

        const settleResolve = (value: T) => {
            if (settled) {
                return;
            }

            settled = true;
            resolve(value);
        };

        timer = setTimeout(() => {
            const diagnostics: DarwinkitDiagnostics = {
                reportPath: findRecentDiagnosticReport(),
                stderrTail: readStderrTail(dk),
            };

            killChild(dk);
            settleReject(new DarwinkitTimeoutError(operation, timeoutMs, diagnostics));
        }, timeoutMs);

        unsubscribers.push(
            dk.on("disconnect", ({ code }) => {
                const diagnostics: DarwinkitDiagnostics = {
                    reportPath: findRecentDiagnosticReport(),
                    stderrTail: readStderrTail(dk),
                };

                closeDarwinKit();
                settleReject(new DarwinkitCrashError(operation, code, diagnostics));
            })
        );

        unsubscribers.push(
            dk.on("error", ({ error }) => {
                const diagnostics: DarwinkitDiagnostics = {
                    reportPath: findRecentDiagnosticReport(),
                    stderrTail: readStderrTail(dk),
                };

                closeDarwinKit();
                const wrapped = new DarwinkitCrashError(operation, null, diagnostics);
                wrapped.cause = error;
                settleReject(wrapped);
            })
        );

        fn(dk).then(settleResolve, (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);

            if (err instanceof DarwinKitError && /timed out after/.test(message)) {
                const diagnostics: DarwinkitDiagnostics = {
                    reportPath: findRecentDiagnosticReport(),
                    stderrTail: readStderrTail(dk),
                };

                killChild(dk);
                settleReject(new DarwinkitTimeoutError(operation, timeoutMs, diagnostics));
                return;
            }

            // Other crash-flavored rejections from the package: pending cleanup after
            // close(), connection failure before ready, or post-reconnect-exhaustion.
            // Rewrap so callers see a consistent DarwinkitCrashError type.
            if (
                /^Client closed$/.test(message) ||
                /^Disconnected$/.test(message) ||
                /^Server exited$/.test(message) ||
                /exited with code .* before ready/.test(message) ||
                /^Transport not connected$/.test(message) ||
                /^Transport already started$/.test(message)
            ) {
                const diagnostics: DarwinkitDiagnostics = {
                    reportPath: findRecentDiagnosticReport(),
                    stderrTail: readStderrTail(dk),
                };

                // The shared client is unusable after any of these (its child is gone or
                // its transport is wedged); drop it so the next call spawns a fresh one
                // instead of failing the same way forever.
                closeDarwinKit();
                const wrapped = new DarwinkitCrashError(operation, null, diagnostics);

                if (err instanceof Error) {
                    wrapped.cause = err;
                }

                settleReject(wrapped);
                return;
            }

            // #448 / #449: DarwinKit's internal "Call reminders.authorized first." should never
            // reach a user as-is, whatever call site produced it.
            settleReject(translateDarwinKitAccessError(err));
        });
    });

    try {
        return await guardedPromise;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }

        for (const unsub of unsubscribers) {
            unsub();
        }

        releaseLease();
    }
}

export interface RemindersAuthResult {
    authorized: boolean;
    status: string;
}

/** #449: names the real responsible app and never sends the user back to a command that does not prompt. */
export function remindersPermissionMessage(status: string): string {
    const host = describeResponsibleIdentity();
    const fix = `System Settings > Privacy & Security > Reminders, set ${host} on, then re-run. macOS grants Reminders access to the responsible app, not to \`tools\`.`;

    switch (status) {
        case "denied":
            return `Reminders access for this process is denied (status: denied). If you just clicked Allow, run the command again. Otherwise: ${fix}`;
        case "restricted":
            return `Reminders access for this process is restricted by a profile or parental controls (status: restricted). ${fix}`;
        default:
            return `Reminders access for this process is not granted (status: ${status}). If you just clicked Allow, run the command again. Otherwise: ${fix}`;
    }
}

export class RemindersPermissionError extends Error {
    readonly name = "RemindersPermissionError";
    readonly status: string;

    constructor(status: string) {
        super(remindersPermissionMessage(status));
        this.status = status;
    }
}

type RemindersClient = {
    authorized: (opts?: { timeout?: number }) => Promise<RemindersAuthResult>;
    authorizationStatus: (opts?: { timeout?: number }) => Promise<RemindersAuthResult>;
    requestFullAccess: (opts?: { timeout?: number }) => Promise<RemindersAuthResult>;
};

export interface RemindersAuthClient {
    authorizationStatus: (options?: GuardOptions) => Promise<RemindersAuthResult>;
    requestAccess: (options?: GuardOptions) => Promise<RemindersAuthResult>;
}

/**
 * Resolves whether this process may use Reminders, requesting access when it is not yet
 * determined (or any other not-authorized status, matching the existing contract) and the
 * caller asked for it. Decoupled from the DarwinKit singleton so it is testable with a fake
 * `RemindersAuthClient` — the equivalent of `resolveCalendarReadAccess` in apple-calendar.ts.
 */
export async function resolveRemindersAuthorization(
    auth: RemindersAuthClient,
    options?: GuardOptions & { requestIfNeeded?: boolean }
): Promise<RemindersAuthResult> {
    let result = await auth.authorizationStatus(options);

    if (!result.authorized && options?.requestIfNeeded !== false) {
        if (shouldAnnounceAccessPrompt(result.status, isInteractive())) {
            logger.info("Asking macOS for Reminders access, watch for a system dialog");
        }

        result = await auth.requestAccess(options);
    }

    return result;
}

export class MacReminders {
    /** Read-only: never shows the macOS prompt. `ensureAuthorized` requests access separately. */
    static async authorizationStatus(options?: GuardOptions): Promise<RemindersAuthResult> {
        return runDarwinkitGuarded(
            getDarwinKit(),
            "reminders.authorization_status",
            (dk) =>
                (dk.reminders as RemindersClient).authorizationStatus({
                    timeout: options?.timeoutMs ?? resolveDefaultTimeoutMs(),
                }),
            options
        );
    }

    /**
     * Triggers the macOS Reminders permission sheet when status is notDetermined (no manual “+” in Settings).
     *
     * The helper that showed the sheet is retired afterwards, whatever the answer: EventKit
     * caches the authorization a process saw at launch, so a long-lived helper born before
     * the grant keeps answering "denied" after the user clicked Allow (observed 2026-09-04 in
     * the dashboard). The next call spawns a fresh helper that reads the current grant.
     */
    static async requestAccess(options?: GuardOptions): Promise<RemindersAuthResult> {
        const timeoutMs = options?.timeoutMs ?? 120_000;

        try {
            return await runDarwinkitGuarded(
                getDarwinKit(),
                "reminders.request_full_access",
                (dk) => (dk.reminders as RemindersClient).requestFullAccess({ timeout: timeoutMs }),
                { ...options, timeoutMs }
            );
        } finally {
            // The client is process-wide and closing it rejects every pending
            // request, so a list or a write running beside this one would fail with
            // `Client closed`. The helper is still retired, just once it is idle.
            closeDarwinKitWhenIdle();
        }
    }

    static async ensureAuthorized(options?: GuardOptions & { requestIfNeeded?: boolean }): Promise<void> {
        const auth = await resolveRemindersAuthorization(
            { authorizationStatus: MacReminders.authorizationStatus, requestAccess: MacReminders.requestAccess },
            options
        );

        if (!auth.authorized) {
            throw new RemindersPermissionError(auth.status);
        }
    }

    static async listLists(options?: GuardOptions): Promise<ReminderListInfo[]> {
        await MacReminders.ensureAuthorized({ timeoutMs: options?.timeoutMs, requestIfNeeded: isInteractive() });
        return MacReminders.listListsUnguarded(options);
    }

    /**
     * Unguarded: a caller that already knows the authorization state (a diagnostic that
     * checked `authorizationStatus()` itself) can list without `ensureAuthorized` re-checking
     * it, which would otherwise risk the doctor rule that a diagnostic must never prompt.
     */
    static async listListsUnguarded(options?: GuardOptions): Promise<ReminderListInfo[]> {
        const result = await runDarwinkitGuarded(
            getDarwinKit(),
            "reminders.lists",
            (dk) => dk.reminders.lists({ timeout: options?.timeoutMs ?? resolveDefaultTimeoutMs() }),
            options
        );
        return result.lists;
    }

    static async listReminders(
        listName?: string | string[],
        options?: GuardOptions & { includeCompleted?: boolean; listIdentifiers?: string[] }
    ): Promise<ReminderInfo[]> {
        await MacReminders.ensureAuthorized({ timeoutMs: options?.timeoutMs, requestIfNeeded: isInteractive() });

        let listIdentifiers: string[] | undefined;

        if (options?.listIdentifiers && options.listIdentifiers.length > 0) {
            listIdentifiers = [...new Set(options.listIdentifiers)];
        } else if (listName) {
            const names = Array.isArray(listName) ? listName : [listName];
            const lists = await MacReminders.listLists(options);
            listIdentifiers = [
                ...new Set(
                    names
                        .map((name) => lists.find((l) => l.title === name)?.identifier)
                        .filter((id): id is string => Boolean(id))
                ),
            ];

            if (listIdentifiers.length === 0) {
                return [];
            }
        }

        const callTimeout = options?.timeoutMs ?? resolveDefaultTimeoutMs();

        if (options?.includeCompleted) {
            const result = await runDarwinkitGuarded(
                getDarwinKit(),
                "reminders.items",
                (dk) => dk.reminders.items({ list_identifiers: listIdentifiers }, { timeout: callTimeout }),
                options
            );
            return result.reminders;
        }

        const result = await runDarwinkitGuarded(
            getDarwinKit(),
            "reminders.incomplete",
            (dk) => dk.reminders.incomplete({ list_identifiers: listIdentifiers }, { timeout: callTimeout }),
            options
        );
        return result.reminders;
    }

    static async searchReminders(query: string, listName?: string, options?: GuardOptions): Promise<ReminderInfo[]> {
        const reminders = await MacReminders.listReminders(listName, { ...options, includeCompleted: true });
        const q = query.toLowerCase();
        return reminders.filter((r) => r.title.toLowerCase().includes(q) || r.notes?.toLowerCase().includes(q));
    }

    static async createReminder(options: {
        title: string;
        notes?: string;
        dueDate?: Date;
        priority?: number;
        listName?: string;
        url?: string;
        timeoutMs?: number;
    }): Promise<string> {
        await MacReminders.ensureAuthorized({ timeoutMs: options.timeoutMs, requestIfNeeded: isInteractive() });

        const listId = await MacReminders.ensureListExists(options.listName ?? "GenesisTools", undefined, {
            timeoutMs: options.timeoutMs,
        });

        const result = await runDarwinkitGuarded(
            getDarwinKit(),
            "reminders.save_item",
            (dk) =>
                dk.reminders.saveItem(
                    {
                        calendar_identifier: listId,
                        title: options.title,
                        notes: options.notes,
                        due_date: options.dueDate?.toISOString(),
                        priority: options.priority ?? 0,
                        url: options.url,
                    },
                    { timeout: options.timeoutMs ?? resolveDefaultTimeoutMs() }
                ),
            { timeoutMs: options.timeoutMs }
        );

        if (!result.success || !result.identifier) {
            throw new Error(`Failed to create reminder: ${result.error ?? "unknown error"}`);
        }

        return result.identifier;
    }

    static async updateReminder(options: {
        reminderId: string;
        listIdentifier: string;
        title: string;
        notes?: string;
        dueDate?: Date | null;
        priority?: number;
        url?: string;
        completed?: boolean;
        timeoutMs?: number;
    }): Promise<void> {
        const dueDate =
            options.dueDate === null ? "" : options.dueDate === undefined ? undefined : options.dueDate.toISOString();

        const result = await runDarwinkitGuarded(
            getDarwinKit(),
            "reminders.save_item",
            (dk) =>
                dk.reminders.saveItem(
                    {
                        id: options.reminderId,
                        calendar_identifier: options.listIdentifier,
                        title: options.title,
                        notes: options.notes,
                        due_date: dueDate,
                        priority: options.priority ?? 0,
                        url: options.url,
                        completed: options.completed,
                    },
                    { timeout: options.timeoutMs ?? resolveDefaultTimeoutMs() }
                ),
            { timeoutMs: options.timeoutMs }
        );

        if (!result.success) {
            throw new Error(`Failed to update reminder: ${result.error ?? "unknown error"}`);
        }
    }

    /**
     * Sets the due date of one item and leaves every other field as the item has it now (title, notes, priority, url,
     * list, completed), because a save writes the whole item.
     */
    static async moveDueDate(options: { reminderId: string; dueDate: Date; timeoutMs?: number }): Promise<void> {
        const reminders = await MacReminders.listReminders(undefined, {
            includeCompleted: true,
            timeoutMs: options.timeoutMs,
        });
        const found = reminders.find((reminder) => reminder.identifier === options.reminderId);

        if (!found) {
            throw new Error(`Reminder not found: ${options.reminderId}`);
        }

        await MacReminders.updateReminder({
            reminderId: found.identifier,
            listIdentifier: found.list_identifier,
            title: found.title,
            notes: found.notes,
            dueDate: options.dueDate,
            priority: found.priority,
            url: found.url,
            completed: found.is_completed,
            timeoutMs: options.timeoutMs,
        });
    }

    static async completeReminder(options: { reminderId: string; timeoutMs?: number }): Promise<boolean> {
        await MacReminders.ensureAuthorized({ timeoutMs: options.timeoutMs, requestIfNeeded: isInteractive() });

        try {
            await runDarwinkitGuarded(
                getDarwinKit(),
                "reminders.complete_item",
                (dk) =>
                    dk.reminders.completeItem(
                        { identifier: options.reminderId },
                        { timeout: options.timeoutMs ?? resolveDefaultTimeoutMs() }
                    ),
                { timeoutMs: options.timeoutMs }
            );
            return true;
        } catch (error) {
            if (error instanceof DarwinkitTimeoutError || error instanceof DarwinkitCrashError) {
                throw error;
            }

            logger.error({ error, reminderId: options.reminderId }, "Failed to complete reminder");
            return false;
        }
    }

    static async deleteReminder(options: { reminderId: string; timeoutMs?: number }): Promise<boolean> {
        await MacReminders.ensureAuthorized({ timeoutMs: options.timeoutMs, requestIfNeeded: isInteractive() });

        try {
            const result = await runDarwinkitGuarded(
                getDarwinKit(),
                "reminders.remove_item",
                (dk) =>
                    dk.reminders.removeItem(
                        { identifier: options.reminderId },
                        { timeout: options.timeoutMs ?? resolveDefaultTimeoutMs() }
                    ),
                { timeoutMs: options.timeoutMs }
            );
            return result.ok;
        } catch (error) {
            if (error instanceof DarwinkitTimeoutError || error instanceof DarwinkitCrashError) {
                throw error;
            }

            logger.error({ error, reminderId: options.reminderId }, "Failed to delete reminder");
            return false;
        }
    }

    static async ensureListExists(name: string, lists?: ReminderListInfo[], options?: GuardOptions): Promise<string> {
        const allLists = lists ?? (await MacReminders.listLists(options));
        const existing = allLists.find((l) => l.title === name);

        if (existing) {
            return existing.identifier;
        }

        throw new Error(`Reminder list "${name}" does not exist. Create it manually in Reminders.app.`);
    }
}
