import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { readProcess } from "@genesiscz/utils/process/processes";
import { isAgentShell, poolSession } from "./agent";
import { type Grant, waitForTurn } from "./ask";
import { type JobOutcome, type JobPlace, placeOf, recordJobRun } from "./job-run";
import type { PoolKind } from "./kinds";
import { kindsOf, type PoolState } from "./policy";
import { isPoolSupported, isSwitchedOff, readPoolConfig, readRoom, stateFor, ticketsDir } from "./state";
import { dropTicket } from "./tickets";

export interface TurnWork {
    kind: PoolKind;
    /** What the list and the line of a waiter call it. */
    shown: string;
    folder?: string;
    signal?: AbortSignal;
    /** Where the lines for the caller go. Default: the log. */
    say?: (line: string) => void;
}

const inside = new AsyncLocalStorage<{ cores: number | null }>();

/** The workers that the pool gave to the job that this code runs in, or null: use your own number. */
export function turnCores(): number | null {
    return inside.getStore()?.cores ?? env.pool.getCores();
}

/** The same test as in the shim: `GT_POOL_JOB` is `<pid>.<session>`, of this session, and that process lives. */
function isInsideJob(): boolean {
    const job = env.pool.getJob();

    if (!job || job.session !== poolSession()) {
        return false;
    }

    const holder = readProcess(job.pid);
    return holder !== null && !holder.zombie;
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

    const grant = await waitForTurn(
        {
            kind: turn.kind,
            row: kindsOf(config.policy)[turn.kind],
            callers: null,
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
        return await work(() => {});
    }

    const askedAt = Date.now();
    const place = placeOf(turn.folder ?? process.cwd());
    const { grant, state } = await turnFor(turn, place);
    let startedAt = Date.now();
    let outcome: JobOutcome = "failed";

    try {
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
