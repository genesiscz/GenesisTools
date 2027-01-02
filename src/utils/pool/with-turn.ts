import { AsyncLocalStorage } from "node:async_hooks";
import { cpus } from "node:os";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { isAgentShell, poolSession } from "./agent";
import { type Grant, waitForTurn } from "./ask";
import { isInsideJob } from "./inside-job";
import { type JobOutcome, type JobPlace, placeOf, recordJobRun } from "./job-run";
import { callersWorkers, type PoolKind } from "./kinds";
import { kindsOf, type PoolState } from "./policy";
import { isPoolSupported, isSwitchedOff, readPoolConfig, readRoom, stateFor, ticketsDir } from "./state";
import { startStepBack } from "./step-back";
import { dropTicket } from "./tickets";

export interface TurnWork {
    kind: PoolKind;
    /** What the list and the line of a waiter call it. */
    shown: string;
    folder?: string;
    /** The arguments of the work: a number of workers that the caller wrote there counts instead of the row's. */
    args?: readonly string[];
    signal?: AbortSignal;
    /** Where the lines for the caller go. Default: the log. */
    say?: (line: string) => void;
}

const inside = new AsyncLocalStorage<{ cores: number | null }>();

/** The workers that the pool gave to the job that this code runs in, or null: use your own number. */
export function turnCores(): number | null {
    return inside.getStore()?.cores ?? env.pool.getCores();
}

/** What the pool is for the work of this process: `off` also where nobody here is an agent. */
export function sessionPoolState(): PoolState {
    const session = poolSession();

    if (!isPoolSupported() || env.pool.isForcedOff() || !isAgentShell() || isSwitchedOff(session)) {
        return "off";
    }

    return stateFor(session, readPoolConfig());
}

/** The turn of this work, or null: the pool is off for this session, or nobody here is an agent. */
async function turnFor(turn: TurnWork, place: JobPlace): Promise<{ grant: Grant | null; state: PoolState }> {
    const session = poolSession();

    if (!isPoolSupported() || env.pool.isForcedOff() || !isAgentShell() || isSwitchedOff(session)) {
        return { grant: null, state: "off" };
    }

    const config = readPoolConfig();
    const state = stateFor(session, config);

    if (state === "off") {
        return { grant: null, state };
    }

    const row = kindsOf(config.policy)[turn.kind];
    const grant = await waitForTurn(
        {
            kind: turn.kind,
            row,
            callers: row.workers ? callersWorkers(row.workers, turn.args ?? [], cpus().length) : null,
            ownerPid: process.pid,
            folder: turn.folder ?? process.cwd(),
            place,
            session,
            shown: turn.shown,
        },
        {
            state,
            readRoom: () => readRoom(config),
            signal: turn.signal,
            say: turn.say ?? ((line) => logger.info({ kind: turn.kind }, line)),
            watchStepBack: startStepBack,
        }
    );
    return { grant, state: grant ? state : "off" };
}

/** An exit code is the only answer of work that says "it failed" without an error. */
const outcomeOf = (result: unknown): JobOutcome => (typeof result === "number" && result !== 0 ? "failed" : "ok");

/**
 * The door for work inside our own process, such as the app build. The turn comes first and the tool's own lock second,
 * always: the pool keeps the line, and the lock keeps the files safe also when the pool is off. Only a process of an
 * agent asks. What the work starts is let through, because its parent has the turn.
 *
 * Its length is measured also without the pool (`pool.run`). The work calls `begin` when it has its own lock, so the
 * length is that of the work and the rest counts as waiting.
 */
export async function withTurn<T>(turn: TurnWork, work: (begin: () => void) => Promise<T>): Promise<T> {
    if (inside.getStore() || isInsideJob()) {
        turn.signal?.throwIfAborted();
        return await work(() => {});
    }

    const askedAt = Date.now();
    const place = placeOf(turn.folder ?? process.cwd());
    const { grant, state } = await turnFor(turn, place);
    let startedAt = Date.now();
    let outcome: JobOutcome = "failed";

    try {
        // Also a turn that was given at once, or no turn at all: work that somebody already gave up on never starts.
        turn.signal?.throwIfAborted();
        const result = await inside.run({ cores: grant?.cores ?? null }, () =>
            work(() => {
                startedAt = Date.now();
            })
        );
        outcome = outcomeOf(result);
        return result;
    } finally {
        if (grant) {
            dropTicket(grant.id, ticketsDir());
        }

        recordJobRun({
            kind: turn.kind,
            shown: turn.shown,
            ...place,
            ms: Date.now() - startedAt,
            waitedMs: startedAt - askedAt,
            outcome,
            state,
            mode: null,
            cores: grant?.cores ?? null,
            by: isAgentShell() ? "agent" : "person",
        });
    }
}
