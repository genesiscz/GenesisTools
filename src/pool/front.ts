import { appendFileSync, mkdirSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { dayLogName, dayLogsDir } from "@genesiscz/utils/logger/day-logs";
// The modules and not the index: this file is started by every heavy command, and the index loads every harness.
import { waitForTurn } from "@genesiscz/utils/pool/ask";
import { callersWorkers } from "@genesiscz/utils/pool/kinds";
import { kindsOf } from "@genesiscz/utils/pool/policy";
import { readPoolConfig, readRoom } from "@genesiscz/utils/pool/state";
import { folderOf, shownCommand } from "./lib/command-line";
import { takeRecords } from "./lib/front-logger";

/**
 * What a shim starts, as one built file: `front.js <kind> <pid of the shim> <session> <folder> <program> <arguments…>`.
 * Answers `<class> <workers|-> <flag|->`, or nothing: the shim then runs the program as without the pool.
 */
export async function front(argv: readonly string[]): Promise<string> {
    const [kind = "", pid = "", session = "", folder = "", program = "", ...args] = argv;
    const config = readPoolConfig();
    const row = kindsOf(config.policy)[kind];
    const { state } = config.policy;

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
            session,
            shown: shownCommand(program, args),
        },
        { state, readRoom: () => readRoom(config), say: (line) => out.printlnErr(line) }
    );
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
        out.print(await front(process.argv.slice(2)));
    } catch (error) {
        logger.warn({ error }, "pool: the front failed, the command runs without a turn");
    }

    writeRecords();
    process.exit(0);
}
