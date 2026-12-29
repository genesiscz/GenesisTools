import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "@genesiscz/utils/logger";
import { classifyPidRecord, type PidRecord } from "./pidfile";
import { signalProcessTree } from "./processes";

/** What a piece of work starts and loads belongs to its scope, also where nobody handed a signal on. */
export interface WorkScope {
    /** Hears of each program that the work starts. */
    onStart: (pid: number) => void;
    /** Ends what the work loads, and refuses a program that would start after it. */
    signal?: AbortSignal;
    /** Throws when nothing may start here. */
    mayStart?: () => void;
}

const scopes = new AsyncLocalStorage<WorkScope>();
let ofProcess: WorkScope | null = null;

const scopeHere = (): WorkScope | null => scopes.getStore() ?? ofProcess;

/** Runs work whose programs and loads end with this scope. A scope inside another one is on its own. */
export const withScope = <T>(scope: WorkScope, work: () => T): T => scopes.run(scope, work);

/** Runs work that belongs to nobody who called: a look at the queue must not end with the job that asked for it. */
export const withoutScope = <T>(work: () => T): T => scopes.exit(work);

/** What a process starts outside of every scope belongs to this one, so nothing of it is forgotten. */
export function setProcessScope(scope: WorkScope | null): void {
    ofProcess = scope;
}

/**
 * Runs work and hears of each program that it starts. Somebody who writes the numbers down can end those programs when
 * this process is killed: a killed service left the exporter of the app behind, and it hung for 14 minutes (2026-12-28).
 */
export function withChildren<T>(onStart: (pid: number) => void, work: () => Promise<T>): Promise<T> {
    const outer = scopeHere();
    return withScope(
        {
            ...outer,
            onStart: (pid) => {
                outer?.onStart(pid);
                onStart(pid);
            },
        },
        work
    );
}

/** A spawner asks before it starts a program. */
export function mayStartChild(): void {
    const scope = scopeHere();
    scope?.mayStart?.();
    scope?.signal?.throwIfAborted();
}

/**
 * A spawner says which program it started, before anything else. Without a listener this does nothing. A listener that
 * throws (it writes the number down, and the disk is full) ends the program: nobody would know of it later.
 */
export function noteChild(pid: number | undefined): void {
    if (pid === undefined) {
        return;
    }

    try {
        scopeHere()?.onStart(pid);
    } catch (error) {
        signalProcessTree(pid, { signal: "SIGKILL", includeSelf: true });
        throw error;
    }
}

/**
 * The caller's own signal together with the one of the scope around it. A loop that tries again asks this one, or it
 * goes on against a scope that already ended. It starts nothing and refuses nothing.
 */
export function stopSignal(own?: AbortSignal | null): AbortSignal | undefined {
    const scoped = scopeHere()?.signal;
    const signals = [...(own ? [own] : []), ...(scoped ? [scoped] : [])];
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

/** The signal for a load: it ends with the caller's own signal, with the scope around it, and after a time. */
export function loadSignal(own?: AbortSignal | null, timeoutMs?: number): AbortSignal | undefined {
    const scope = scopeHere();
    scope?.mayStart?.();
    const signals = [
        ...(own ? [own] : []),
        ...(scope?.signal ? [scope.signal] : []),
        ...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]),
    ];
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

/** Without a command the start time alone says that it is the same one: `classifyPidRecord` compares it. */
export const isStillThere = (program: PidRecord): boolean => {
    const { status } = classifyPidRecord(program);
    return status === "live" || (status === "unverified" && program.startedAt !== null);
};

/** Ends the programs of a list that still run. A number that another program has now is left alone. */
export function endPrograms(programs: readonly PidRecord[]): number {
    const living = programs.filter(isStillThere);

    for (const { pid, command } of living) {
        logger.warn({ pid, command: command?.slice(0, 120) }, "ending a program that outlived the one that started it");
        // What it started ends with it: a shell that is gone leaves its ffmpeg running.
        signalProcessTree(pid, { signal: "SIGKILL", includeSelf: true });

        try {
            // pid-verified: the command and the start time of this number were compared a line above.
            process.kill(-pid, "SIGKILL");
        } catch (error) {
            logger.debug({ error, pid }, "it led no group, or the group is gone");
        }
    }

    return living.length;
}
