import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { readProcess } from "@genesiscz/utils/process/processes";
import { isAgentShell, poolSession } from "./agent";
import { waitForTurn } from "./ask";
import type { PoolKind } from "./kinds";
import { kindsOf } from "./policy";
import { isPoolSupported, isSwitchedOff, readPoolConfig, readRoom, ticketsDir } from "./state";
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

/**
 * The door for work inside our own process, such as the app build. The turn comes first and the tool's own lock second,
 * always: the pool keeps the line, and the lock keeps the files safe also when the pool is off. Only a process of an
 * agent asks. What the work starts is let through, because its parent has the turn.
 */
export async function withTurn<T>(turn: TurnWork, work: () => Promise<T>): Promise<T> {
    if (!isPoolSupported() || isSwitchedOff() || env.pool.isForcedOff() || !isAgentShell()) {
        return await work();
    }

    const config = readPoolConfig();
    const { state } = config.policy;

    if (state === "off" || inside.getStore() || isInsideJob()) {
        return await work();
    }

    const grant = await waitForTurn(
        {
            kind: turn.kind,
            row: kindsOf(config.policy)[turn.kind],
            callers: null,
            ownerPid: process.pid,
            folder: turn.folder ?? process.cwd(),
            session: poolSession(),
            shown: turn.shown,
        },
        {
            state,
            readRoom: () => readRoom(config),
            signal: turn.signal,
            say: turn.say ?? ((line) => logger.info({ kind: turn.kind }, line)),
        }
    );

    try {
        return await inside.run({ cores: grant?.cores ?? null }, work);
    } finally {
        if (grant) {
            dropTicket(grant.id, ticketsDir());
        }
    }
}
