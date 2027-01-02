import { mkdirSync, readFileSync } from "node:fs";
import { cpus, constants as osConstants } from "node:os";
import { env } from "@genesiscz/utils/env";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    type KindRow,
    poolDir,
    poolSession,
    readPoolConfig,
    readRoom,
    ticketsDir,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { waitForTurn } from "@genesiscz/utils/pool/ask";
import { placeOf, recordJobRun } from "@genesiscz/utils/pool/job-run";
import { dropTicket } from "@genesiscz/utils/pool/tickets";
import { sessionPoolState } from "@genesiscz/utils/pool/with-turn";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { shownCommand } from "./command-line";

const KEEP = 200;
const KEEP_MS = 30 * 24 * 60 * 60_000;
export const SKIP_KIND = "skip";

/** One run that shared with nobody, and the order of the user that it was for. */
export interface SkippedRun {
    at: number;
    session: string;
    why: string;
    /** The first words, never the whole line. */
    shown: string;
    ms: number;
    code: number;
}

const skipsFile = (): string => poolDir("skips.json");

const isSkippedRun = (value: unknown): value is SkippedRun =>
    isJsonObject(value) &&
    typeof value.at === "number" &&
    typeof value.why === "string" &&
    typeof value.shown === "string";

export function readSkips(now = Date.now()): SkippedRun[] {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(skipsFile(), "utf8"), { strict: true });
        return Array.isArray(value) ? value.filter(isSkippedRun).filter(({ at }) => now - at < KEEP_MS) : [];
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error }, "pool: the list of the skipped runs could not be read");
        }

        return [];
    }
}

async function keepSkip(run: SkippedRun): Promise<void> {
    await withPoolLock(() => {
        mkdirSync(poolDir(), { recursive: true });
        atomicWriteFileSync(skipsFile(), SafeJSON.stringify([...readSkips(run.at), run].slice(-KEEP)));
    });
}

/** All cores, the normal class, and no lock of its own: it starts at once. */
const exactRow = (): KindRow => ({ title: "exact numbers", cores: cpus().length, class: "normal", starts: [] });

/**
 * Runs one command whose numbers must be exact. It gets all cores and is never stepped back. While it runs, builds of
 * others step back and a new test suite gets two workers. Answers its exit code.
 */
export async function runExact(command: readonly string[], why: string): Promise<number> {
    const session = poolSession();
    const shown = shownCommand(command[0], command.slice(1));
    const folder = process.cwd();
    const state = sessionPoolState();
    const grant =
        state === "off"
            ? null
            : await waitForTurn(
                  {
                      kind: SKIP_KIND,
                      row: exactRow(),
                      callers: null,
                      ownerPid: process.pid,
                      folder,
                      place: placeOf(folder),
                      session,
                      shown,
                      exact: true,
                  },
                  { state, readRoom: () => readRoom(readPoolConfig()), say: (line) => logger.info(line) }
              );
    const at = Date.now();
    const inherited = { ...env.getProcessEnv() };
    delete inherited.GT_POOL_CORES;
    // What it starts asks for no turn: a process above it, this one, has it.
    const child = Bun.spawn([...command], {
        stdio: ["inherit", "inherit", "inherit"],
        env: { ...inherited, GT_POOL_JOB: `${process.pid}.${session}` },
    });
    const pass = (signal: NodeJS.Signals): void => child.kill(signal);
    process.on("SIGTERM", pass).on("SIGHUP", pass);
    // The terminal sends Ctrl+C to both. This one stays until the command has ended, and then gives its exit code.
    const stay = (): void => {};
    process.on("SIGINT", stay);

    try {
        const ended = await child.exited;
        const signal = child.signalCode;
        const code = signal ? 128 + (osConstants.signals[signal] ?? 0) : ended;
        const ms = Date.now() - at;
        await keepSkip({ at, session, why, shown, ms, code });
        recordJobRun({
            kind: SKIP_KIND,
            shown,
            ...placeOf(folder),
            ms,
            waitedMs: 0,
            outcome: signal ? "stopped" : code === 0 ? "ok" : "failed",
            state: "off",
            mode: null,
            cores: null,
            by: session ? "agent" : "person",
        });
        return code;
    } finally {
        process.off("SIGTERM", pass).off("SIGHUP", pass).off("SIGINT", stay);

        if (grant) {
            dropTicket(grant.id, ticketsDir());
        }
    }
}
