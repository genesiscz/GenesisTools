/**
 * The logger of the built front (`buildFront` puts it in the place of `@genesiscz/utils/logger`). The shared one loads
 * pino at run time, and beside the built file there is no `node_modules`: Bun fetched it from npm at the first start.
 * This one keeps the records from `info` up, and the front writes them into the day log at its end. It imports nothing,
 * because the modules below use the logger while they load.
 */
export interface LogRecord {
    level: number;
    time: string;
    [key: string]: unknown;
}

const records: LogRecord[] = [];

function shownError(error: unknown): unknown {
    return error instanceof Error ? { type: error.name, message: error.message, stack: error.stack } : error;
}

function loggerWith(bindings: object) {
    const at =
        (level: number) =>
        (first: unknown, message?: string): void => {
            const detail = typeof first === "object" && first !== null ? Object.entries(first) : [];
            records.push({
                level,
                time: new Date().toISOString(),
                pid: process.pid,
                tool: "pool",
                ...bindings,
                ...Object.fromEntries(detail.map(([key, value]) => [key, shownError(value)])),
                msg: typeof first === "string" ? first : message,
            });
        };
    const silent = (): void => {};
    return {
        trace: silent,
        debug: silent,
        info: at(30),
        warn: at(40),
        error: at(50),
        fatal: at(60),
        flush: silent,
        level: "info",
        child: (more: object) => loggerWith({ ...bindings, ...more }),
        scoped: (component: string) => ({ log: loggerWith({ ...bindings, component }), out }),
    };
}

export const out = {
    print: (text: string): void => void process.stdout.write(text),
    println: (text = ""): void => void process.stdout.write(`${text}\n`),
    printlnErr: (text = ""): void => void process.stderr.write(`${text}\n`),
};

export const logger: ReturnType<typeof loggerWith> = loggerWith({});

/** The records since the last call. */
export function takeRecords(): LogRecord[] {
    return records.splice(0);
}
