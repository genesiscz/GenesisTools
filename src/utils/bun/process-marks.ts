import { formatLocalDate, getDaysInPeriodInclusive } from "@genesiscz/utils/date";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { dayLogPath } from "@genesiscz/utils/logger/day-logs";
import { type ProcessMark, processMarksDir } from "./process-mark";

function isProcessMark(value: unknown): value is ProcessMark {
    return (
        typeof value === "object" &&
        value !== null &&
        "main" in value &&
        typeof value.main === "string" &&
        "at" in value &&
        typeof value.at === "string" &&
        "args" in value &&
        Array.isArray(value.args)
    );
}

/** The clocks of the report and of the line are the same; the process starts a little before its first script line. */
const SLACK_MS = 1_000;

/**
 * The line of the process that had `pid` between `from` and `to`. A pid comes back within the hour on a busy Mac, so
 * the times decide; of several lines the last one wins, because a test worker writes one for each file it runs.
 */
export function findProcessMark({
    pid,
    from,
    to,
    dir,
}: {
    pid: number;
    from: Date;
    to: Date;
    dir?: string;
}): ProcessMark | null {
    // Every local day of the life: a test worker writes a line per file, and a start can cross midnight.
    const days = getDaysInPeriodInclusive(
        formatLocalDate(new Date(from.getTime() - SLACK_MS)),
        formatLocalDate(new Date(to.getTime() + SLACK_MS))
    ).map((day) => day.date);
    const needle = `"pid":${pid},`;
    let found: ProcessMark | null = null;

    const logsDir = dir ?? processMarksDir();

    for (const day of days) {
        const path = dayLogPath(day, { kind: "processes", dir: logsDir });

        if (!path) {
            continue;
        }

        for (const line of readLinesSync(path)) {
            if (!line.includes(needle)) {
                continue;
            }

            try {
                const mark: unknown = SafeJSON.parse(line, { strict: true });
                const at = isProcessMark(mark) ? Date.parse(mark.at) : Number.NaN;

                if (isProcessMark(mark) && at >= from.getTime() - SLACK_MS && at <= to.getTime() + SLACK_MS) {
                    found = mark;
                }
            } catch (error) {
                // A line cut by a full disk; the rest of the day still reads.
                logger.debug({ error, day }, "process marks: skipped an unreadable line");
            }
        }
    }

    return found;
}

/** `src/metrics/index.ts serve in /private/tmp, session 1a2b3c4d`: what ran, in the words a person looks for. */
export function describeProcessMark(mark: ProcessMark): string {
    const script = /\/((?:src|scripts|plugins|\.claude)\/.+)$/.exec(mark.main)?.[1] ?? mark.main;
    return [
        [script, ...mark.args].join(" "),
        ` in ${mark.cwd}`,
        mark.store ? `, store ${mark.store}` : "",
        mark.session ? `, session ${mark.session.slice(0, 8)}` : "",
    ].join("");
}
