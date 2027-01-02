import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { dayLogName, dayLogsDir } from "@genesiscz/utils/logger/day-logs";
// The modules and not the index: this file is started by every heavy command, and the index loads every harness.
import { waitForTurn } from "@genesiscz/utils/pool/ask";
import { withPoolLock } from "@genesiscz/utils/pool/command-lock";
import { placeOf } from "@genesiscz/utils/pool/job-run";
import { callersWorkers } from "@genesiscz/utils/pool/kinds";
import { kindsOf } from "@genesiscz/utils/pool/policy";
import { readPoolConfig, readRoom, stateFor, ticketsDir } from "@genesiscz/utils/pool/state";
import { runStepBack, STEP_BACK_FLAG, startStepBack } from "@genesiscz/utils/pool/step-back";
import { endFile, ticketFile } from "@genesiscz/utils/pool/tickets";
import { dropTrials } from "@genesiscz/utils/pool/trial";
import { folderOf, packageOf, shownCommand } from "./lib/command-line";
import { takeRecords } from "./lib/front-logger";
import { watchEnd } from "./lib/watch-end";

/**
 * What a shim starts, as one built file: `front.js <kind> <pid of the shim> <session> <folder> <program> <arguments…>`.
 * Answers `<class> <workers|-> <flag|->`, or nothing: the shim then runs the program as without the pool.
 */
export async function front(argv: readonly string[]): Promise<string> {
    const [kind = "", pid = "", session = "", folder = "", program = "", ...args] = argv;
    const config = readPoolConfig();
    const row = kindsOf(config.policy)[kind];
    const state = stateFor(session, config);

    // A trial whose time is over: without its file the next shim of this session does not ask any more. Only a shim
    // names a session: `doctor` starts the front without one, and it changes nothing.
    if (state === "off" && session) {
        await withPoolLock(() => dropTrials("ended"));
    }

    if (!row || state === "off") {
        return "";
    }

    const grant = await waitForTurn(
        {
            kind,
            row,
            callers: row.workers ? callersWorkers(row.workers, args, cpus().length) : null,
            ownerPid: Number(pid),
            folder: folderOf(program, args, folder),
            place: placeOf(program === "swift" ? packageOf(args, folder) : folderOf(program, args, folder)),
            session,
            shown: shownCommand(program, args),
        },
        { state, readRoom: () => readRoom(config), say: (line) => out.printlnErr(line), watchStepBack: startStepBack }
    );

    // A job inside a job has no ticket of its own, and its length is a part of the other one.
    if (grant && existsSync(ticketFile(grant.id, ticketsDir()))) {
        watchEnd(Number(pid), endFile(grant.id, ticketsDir()));
    }

    return grant ? `${grant.class} ${grant.cores ?? "-"} ${(grant.cores && row.workers?.flag) || "-"}` : "";
}

function writeRecords(): void {
    const lines = takeRecords().map((record) => `${SafeJSON.stringify(record)}\n`);

    if (lines.length > 0) {
        mkdirSync(dayLogsDir(), { recursive: true });
        appendFileSync(join(dayLogsDir(), dayLogName(formatLocalDate(new Date()))), lines.join(""));
    }
}

if (import.meta.main) {
    try {
        if (process.argv[2] === STEP_BACK_FLAG) {
            await runStepBack();
        } else {
            out.print(await front(process.argv.slice(2)));
        }
    } catch (error) {
        logger.warn({ error }, "pool: the front failed, the command runs without a turn");
    }

    writeRecords();
    process.exit(0);
}
