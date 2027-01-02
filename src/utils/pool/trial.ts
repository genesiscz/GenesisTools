import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import type { PoolState } from "./policy";

/** The words of the owner on which an agent started a trial, and where they stand. */
export interface TrialWords {
    quote: string;
    /** The session in which the owner wrote them. */
    sessionId: string;
    at?: string;
}

/**
 * The pool for one session while it is off for all others. One file for each session, named like the session, because
 * the shim asks only whether the file is there. It ends by itself.
 */
export interface PoolTrial {
    v: 1;
    session: string;
    state: Exclude<PoolState, "off">;
    /** Epoch ms. */
    until: number;
    by: "owner" | "agent";
    words?: TrialWords;
}

/** A name that is safe as a file, for the shim too: it puts the session behind a folder without looking at it. */
const SESSION = /^[A-Za-z0-9][\w-]{7,199}$/;

export const trialDir = (): string => genesisToolsDir("pool", "trial");
export const trialFile = (session: string): string => genesisToolsDir("pool", "trial", session);
export const isTrialSession = (session: string): boolean => SESSION.test(session);

function isTrial(value: unknown): value is PoolTrial {
    return (
        typeof value === "object" &&
        value !== null &&
        "session" in value &&
        typeof value.session === "string" &&
        "state" in value &&
        (value.state === "yield" || value.state === "on") &&
        "until" in value &&
        typeof value.until === "number"
    );
}

function readFile(session: string): PoolTrial | null {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(trialFile(session), "utf8"), { strict: true });
        return isTrial(value) ? value : null;
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, session }, "pool: a trial could not be read");
        }

        return null;
    }
}

/** The trial of this session, or null when it has none or its time is over. */
export function readTrial(session: string, now = Date.now()): PoolTrial | null {
    const trial = isTrialSession(session) ? readFile(session) : null;
    return trial && trial.until > now ? trial : null;
}

function trialSessions(): string[] {
    try {
        return readdirSync(trialDir()).filter(isTrialSession);
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error }, "pool: the trials could not be listed");
        }

        return [];
    }
}

export function readTrials(now = Date.now()): PoolTrial[] {
    return trialSessions().flatMap((session) => readTrial(session, now) ?? []);
}

/** Removes the files of trials: all of them, or those whose time is over, so their shims stop to ask. */
export function dropTrials(which: "all" | "ended", now = Date.now()): string[] {
    const gone = trialSessions().filter((session) => which === "all" || readTrial(session, now) === null);

    for (const session of gone) {
        try {
            unlinkSync(trialFile(session));
        } catch (error) {
            if (!isMissingFileError(error)) {
                throw error;
            }
        }
    }

    return gone;
}
