import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Writable } from "node:stream";
import { formatLocalDate } from "@genesiscz/utils/date";
import { env } from "@genesiscz/utils/env";
import { startDailyCompressionOnce } from "@genesiscz/utils/logger/daily-trigger";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { currentTraceId } from "@genesiscz/utils/trace";
import pc from "picocolors";
import type pino from "pino";
import type PinoPretty from "pino-pretty";

// pino + pino-pretty cost ~25ms to parse. Every module in the repo imports
// the logger, so both load lazily on the first log call instead of taxing
// every import (guarded by logger/import-graph.test.ts). `require` (not
// `await import`) because createLogger is synchronous.
type PinoFn = typeof import("pino");
type PinoPrettyFn = typeof import("pino-pretty");
const requireLazy = createRequire(import.meta.url);

let _pinoFn: PinoFn | null = null;
function loadPino(): PinoFn {
    if (_pinoFn === null) {
        _pinoFn = requireLazy("pino") as PinoFn;
    }

    return _pinoFn;
}

// ESM cycle logger.ts ⇄ logger/out.ts is safe: makeOut is a HOISTED
// `export function` (resolvable while out.ts is mid-eval) and out.ts touches
// `logger` only inside closures, never at module-eval. Never convert to
// require() (not a Bun ESM default) or a dynamic import (loses sync ordering).
import { makeOut, type Out } from "./logger/out";

// Surface the standalone unscoped `out` through the package entry so callers
// can `import { out } from "@genesiscz/utils/logger"` (the two-layer model's user-facing
// channel). No new ESM-cycle risk: logger.ts already statically depends on
// ./logger/out for makeOut — this re-export adds nothing to the cycle graph.
export { out } from "./logger/out";

type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "silent";

// Console threshold is a runtime-mutable module-level value; the pino root
// stays "trace" (file never starves) and a gated Writable (built in
// createLogger) drops sub-threshold records before pino-pretty. Mutating this
// via setConsoleLevel()/configureLogger() retroactively re-gates already
// created children — no rebuild, see spec §3.1.
// Mirrors pino.levels.values (no "silent" — pino's map omits it too). Static
// so validating the env var does not force pino to load at module scope.
const PINO_LEVEL_VALUES: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

function getConsoleLevel(): pino.LevelWithSilent {
    if (env.log.isTrace()) {
        return "trace";
    }

    if (env.log.isDebug()) {
        return "debug";
    }

    if (env.log.isSilent()) {
        return "silent";
    }

    const consoleLevelEnv = env.log.getConsoleLevel() as pino.LevelWithSilent | undefined;
    if (consoleLevelEnv && consoleLevelEnv in PINO_LEVEL_VALUES) {
        return consoleLevelEnv;
    }

    return "info";
}

let consoleLevel: pino.LevelWithSilent = getConsoleLevel();
export function setConsoleLevel(l: pino.LevelWithSilent): void {
    consoleLevel = l;
}

const prefixPid = env.log.shouldIncludePid();
// pino-pretty writes to STDERR (see createLogger below), so the minimalLevels
// WARN/ERROR color prefixer must key off stderr.isTTY too — otherwise ANSI
// leaks when stderr is redirected, or color is suppressed when only stderr
// is interactive. PR #176 review t19.
const isTerminal = process.stderr.isTTY === true;

/**
 * The `minimalLevels` level badge for WARN/ERROR (empty for info/debug/trace).
 * MUST NOT append its own trailing colon: pino-pretty's own prettifier
 * (lib/pretty.js) appends exactly one ':' to this string unless it already
 * ends with one. A colon baked in here, inside a `pc.red(...)` color wrap,
 * ends the string with the ANSI reset escape code rather than literal ':' —
 * so pino-pretty's check misses it and appends a second, bare colon,
 * rendering as "ERROR::" (#447). Letting pino-pretty add the only colon
 * keeps it singular whether or not the label is colorized.
 */
export function formatMinimalLevelLabel(logLevelValue: unknown): string {
    const lvl = String(logLevelValue).toLowerCase();
    // pino sends level as number (40=warn, 50=error) or label
    if (lvl === "warn" || lvl === "40") {
        return isTerminal ? pc.yellow("WARN") : "WARN";
    }

    if (lvl === "error" || lvl === "50") {
        return isTerminal ? pc.red("ERROR") : "ERROR";
    }

    return ""; // hide for trace/debug/info
}

export interface LoggerOptions {
    level?: LogLevel;
    logToFile?: boolean;
    includeTimestamp?: boolean;
    prefixPid?: boolean;
    timestampFormat?: string | false;
    /** Hide level prefix for info/debug/trace, only show for warn/error */
    minimalLevels?: boolean;
}

export interface LoggerConfig {
    includeTimestamp?: boolean;
    timestampFormat?: string;
    logToFile?: boolean;
    level?: LogLevel;
}

// Global config. includeTimestamp only gates the CONSOLE time prefix —
// file records always carry an ISO `time` field (day-stamped files without
// intra-day times made log forensics impossible).
let globalConfig: LoggerConfig = {
    includeTimestamp: false,
    timestampFormat: "HH:MM:ss",
};
let fileLogWarningShown = false;

/**
 * `O_CLOEXEC`, which `fs.constants` does not carry, by platform. Without it every program a process execs inherits
 * the open day log: the `tools` wrapper logs and then execs the GenesisTools.app launcher, and on 2026-11-01 the
 * launchers and the agent sessions under them held 14 to 61 handles on each old day log, so a day the daily pass had
 * compressed and removed still filled the disk. Elsewhere (Windows) the file opens with plain append.
 */
const O_CLOEXEC_BY_PLATFORM: Partial<Record<NodeJS.Platform, number>> = { darwin: 0x1000000, linux: 0o2000000 };

function appendFlags(): string | number {
    const cloexec = O_CLOEXEC_BY_PLATFORM[process.platform];

    if (cloexec === undefined) {
        return "a";
    }

    return fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | cloexec;
}

/**
 * Sync file destination that follows the local date: each write lands in
 * today's `<YYYY-MM-DD>.log`, re-opening the file when midnight passes.
 * A static `pino.destination` pins the file chosen at process start, so
 * long-running processes (TUIs, daemons) kept writing "today's" events into
 * yesterday's log — which broke time-window forensics across day files.
 *
 * The day's file is also closed at midnight by an unref'd timer, so an idle
 * process (a server between requests) does not hold yesterday's file open
 * until its next write, possibly days later, after the daily pass replaced it
 * with its `.zst`.
 *
 * The directory is resolved on every write too, so the sink follows
 * GENESIS_TOOLS_HOME. The root logger is built on first use, and a module that
 * calls `logger.scoped()` at import time (`process/ps.ts`, loaded by the test
 * worker-log preload) builds it before the test sandbox sets that variable.
 * A fixed directory then sent every test record into the real day log.
 *
 * Exported for tests; `now` is the clock the day and the rollover come from.
 */
export function createDailyFileStream(
    resolveLogDir: () => string,
    { now: clock = Date.now }: { now?: () => number } = {}
): Writable {
    let fd: number | null = null;
    let openDir = "";
    let nextRolloverAt = 0;
    let rollover: ReturnType<typeof setTimeout> | undefined;

    const closeFd = (): void => {
        clearTimeout(rollover);
        rollover = undefined;

        if (fd === null) {
            return;
        }

        try {
            fs.closeSync(fd);
        } catch (err) {
            process.stderr.write(`[logger] Failed to close rolled-over log file: ${err}\n`);
        }

        fd = null;
    };

    const ensureFd = (): number => {
        const now = clock();
        const logDir = resolveLogDir();

        if (fd === null || now >= nextRolloverAt || logDir !== openDir) {
            closeFd();
            const day = new Date(now);
            fs.mkdirSync(logDir, { recursive: true });
            fd = fs.openSync(path.join(logDir, `${formatLocalDate(day)}.log`), appendFlags());
            openDir = logDir;
            const midnight = new Date(day);
            midnight.setHours(24, 0, 0, 0);
            nextRolloverAt = midnight.getTime();
            rollover = setTimeout(closeFd, nextRolloverAt - now);
            rollover.unref();
            startDailyCompressionOnce(logDir, formatLocalDate(day));
        }

        return fd;
    };

    // Open eagerly so createLogger's try/catch reports permission/disk errors
    // at startup, matching the old pino.destination behavior.
    ensureFd();

    return new Writable({
        decodeStrings: false,
        write(chunk, _enc, cb) {
            try {
                const fdNow = ensureFd();
                fs.writeSync(fdNow, chunk);
            } catch (err) {
                if (!fileLogWarningShown && process.stderr && typeof process.stderr.write === "function") {
                    fileLogWarningShown = true;
                    process.stderr.write(`[logger] Log file write failed: ${err}\n`);
                }
            }

            cb();
        },
        destroy(err, cb) {
            clearTimeout(rollover);
            rollover = undefined;

            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore during teardown
                }
                fd = null;
            }

            cb(err);
        },
    });
}

const ERROR_FIELD_LOG_CHARS = 2_000;
const ERROR_STACK_LOG_LINES = 60;
const ERROR_STACK_LINE_CHARS = 500;

/**
 * pino's error serializer with every string field and the stack cut to a bounded size. A message can carry a whole
 * file (ENAMETOOLONG names the path it was given, a parse error quotes its input), pino keeps the error's own
 * fields (`path`, `dest`) whole, and the stack repeats it, so one widget warning wrote 8 MB into the day log,
 * 87 times on 2026-10-08. `<field>Chars` keeps the original length (`messageChars`, `pathChars`).
 */
function boundedErrorSerializer(serialize: (err: Error) => unknown): (err: Error) => unknown {
    return (err) => {
        const serialized = serialize(err);
        if (!serialized || typeof serialized !== "object") {
            return serialized;
        }

        for (const [key, value] of Object.entries(serialized)) {
            // Bun's ResolveMessage and BuildMessage keep toJSON and toString as enumerable prototype methods,
            // so pino's serializer copies them onto a plain object. The JSON writer then calls that native
            // toJSON on the wrong receiver, it throws, and the whole field became "[unable to serialize, ...]".
            if (typeof value === "function") {
                Reflect.deleteProperty(serialized, key);
                continue;
            }

            if (key !== "stack" && typeof value === "string" && value.length > ERROR_FIELD_LOG_CHARS) {
                Object.assign(serialized, {
                    [key]: `${value.slice(0, ERROR_FIELD_LOG_CHARS)}…`,
                    [`${key}Chars`]: value.length,
                });
            }
        }

        if ("stack" in serialized && typeof serialized.stack === "string") {
            const lines = serialized.stack.split("\n");
            const bounded = lines
                .slice(0, ERROR_STACK_LOG_LINES)
                .map((line) =>
                    line.length > ERROR_STACK_LINE_CHARS ? `${line.slice(0, ERROR_STACK_LINE_CHARS)}…` : line
                );
            Object.assign(serialized, { stack: bounded.join("\n") });
        }

        return serialized;
    };
}

/**
 * Create a pino logger with pretty printing
 */
export const createLogger = (options: LoggerOptions = {}): pino.Logger => {
    const {
        logToFile = false,
        includeTimestamp = globalConfig.includeTimestamp ?? false,
        prefixPid: showPid = prefixPid,
        timestampFormat = includeTimestamp ? (globalConfig.timestampFormat ?? "HH:MM:ss") : false,
        minimalLevels = false,
    } = options;

    const streams: pino.StreamEntry[] = [];

    // File stream (if enabled) — ALWAYS debug+, independent of the console
    // gate, so the file never starves no matter how high the console threshold.
    if (logToFile) {
        try {
            streams.push({
                level: "debug" as pino.Level,
                stream: createDailyFileStream(() => env.log.getDirectory() ?? genesisToolsDir("logs")),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            if (!fileLogWarningShown && process.stderr && typeof process.stderr.write === "function") {
                fileLogWarningShown = true;
                process.stderr.write(
                    `[logger] Failed to open log file in ${env.log.getDirectory() ?? genesisToolsDir("logs")}: ${message}\n`
                );
            }
        }
    }

    // Console stream → STDERR (stdout is reserved for machine results via
    // out.result). A gated Writable drops records below the *mutable*
    // module-level consoleLevel before pino-pretty, so setConsoleLevel() /
    // configureLogger() retroactively re-gate already-created children — the
    // root pino stays "trace" so the file sink never starves (spec §3.1).
    // `destination` is the process.stderr STREAM, not fd 2: same fd in prod,
    // but pino-pretty pipes through it so test stderr shims still intercept.
    if (process.stderr && typeof process.stderr.write === "function") {
        const prettyOptions: PinoPretty.PrettyOptions = {
            destination: process.stderr,
            sync: true,
            colorize: process.stderr.isTTY === true,
            translateTime: timestampFormat,
            // Ambient bindings (tool from runTool's setBaseBinding, component
            // from scoped()) are file-log context, not console content —
            // without ignoring them every console line echoes `tool: "x"` as
            // an indented field line. component stays visible inline instead.
            messageFormat: "{if component}[{component}] {end}{msg}",
            // `time` is always in the record for the file sink; hide it on the
            // console unless the caller opted into timestamps.
            ignore: [
                showPid ? "hostname,tool,component" : "pid,hostname,tool,component",
                includeTimestamp ? null : "time",
            ]
                .filter(Boolean)
                .join(","),
        };

        // minimalLevels: hide level for info/debug/trace, colored WARN/ERROR.
        // picocolors, not chalk: pc costs ~2ms at import vs chalk's ~4ms and
        // is the repo-standard color lib.
        if (minimalLevels) {
            prettyOptions.customPrettifiers = { level: formatMinimalLevelLabel };
        }

        // pino-pretty loads at the first record that passes the console gate, so a run
        // that logs nothing to the console never pays its parse cost.
        let pretty: ReturnType<PinoPrettyFn> | undefined;
        const prettyStream = (): ReturnType<PinoPrettyFn> => {
            pretty ??= (requireLazy("pino-pretty") as PinoPrettyFn)(prettyOptions);
            return pretty;
        };
        const gated = new Writable({
            write(chunk, _enc, cb) {
                try {
                    // biome-ignore lint/style/noRestrictedGlobals: pino records are strict machine JSON; comment-json would re-add the import-time cost this file avoids
                    const record = JSON.parse(chunk.toString()) as { level: number; fileOnly?: unknown };
                    // A record that the caller already told the user (a sentence on stderr) goes to the day log only.
                    if (record.fileOnly === true) {
                        cb();
                        return;
                    }

                    const lvl = record.level;
                    // "silent" has no entry → threshold undefined → drop all,
                    // matching pino.levels.values[consoleLevel] semantics.
                    const threshold = PINO_LEVEL_VALUES[consoleLevel];
                    if (threshold !== undefined && lvl >= threshold) {
                        prettyStream().write(chunk);
                    }
                } catch {
                    // Fail-open: an unparseable record still reaches the user.
                    // We cannot logger.* here — that recurses into this sink.
                    prettyStream().write(chunk);
                }

                cb();
            },
        });
        streams.push({ level: "trace" as pino.Level, stream: gated });
    }

    const pinoFn = loadPino();
    const errorSerializer = boundedErrorSerializer(pinoFn.stdSerializers.err);
    const baseConfig: pino.LoggerOptions = {
        level: "trace",
        // Always stamp records — the file sink needs `time` for forensics;
        // console visibility is controlled via pino-pretty's ignore list above.
        timestamp: pinoFn.stdTimeFunctions.isoTime,
        // An Error's own properties are non-enumerable, so `logger.warn({ error: err })`
        // serialized to a useless `error: {}` (observed while triaging a failed
        // consolidate vote batch). The house convention is to pass the raw error, so
        // both key spellings get pino's error serializer; non-Errors pass through.
        serializers: { err: errorSerializer, error: errorSerializer },
        ...(showPid && { base: { pid: process.pid } }),
        // A record's `pid` is the process that wrote it: day-log readers filter a run's lines by it
        // (`tools genesis-tools logs show`). 148 calls pass another process's id as `pid` (a child, a lock
        // holder, a cache writer), and pino lets that key overwrite the writer's, so the line moved to the
        // other process and the writer was lost (2026-11-11: the roster-cache "stale" lines named the dead
        // writer, never the reader). Such a value is kept as `targetPid`.
        formatters: { log: keepWriterPid },
        // GenesisTools.app's per-call id (utils/trace.ts): a day-log record names the app call it served.
        mixin: () => {
            const traceId = currentTraceId();
            return traceId ? { traceId } : {};
        },
    };

    const logger = pinoFn(baseConfig, pinoFn.multistream(streams));

    // Streams are sync (file + pretty); no per-call flush wrap needed — pino
    // writes synchronously, so output ordering is preserved as-is.
    return logger;
};

export type Logger = pino.Logger;

/** pino's `formatters.log`: a `pid` that is not this process's moves to `targetPid` (see `baseConfig`). */
export function keepWriterPid(record: Record<string, unknown>): Record<string, unknown> {
    if (!("pid" in record) || record.pid === process.pid) {
        return record;
    }

    const { pid, ...rest } = record;
    return { ...rest, targetPid: pid };
}

let _pino: pino.Logger | null = null;
function get(): pino.Logger {
    if (_pino === null) {
        _pino = createLogger({ logToFile: true, minimalLevels: true });
    }

    return _pino;
}

// Base binding (e.g. `{ tool }`) set once by the runTool bootstrap before
// parseAsync. The root pino is NEVER rebuilt; instead a single long-lived
// child carries the base bindings, and every facade method + scoped()
// delegates through eff() so the binding is in the chain. The `.level`
// getter/setter stays on get() (root level is the right setter; child levels
// propagate down — eff() is a child of get(), so the console gate, which
// reads the module-level consoleLevel not logger.level, still works).
// NOTE: scoped children created BEFORE setBaseBinding() (module-init time) do
// NOT retroactively gain the base binding — only post-call scoped/log calls
// do. runTool calls setBaseBinding before parseAsync, so action code is fine.
let _base: Record<string, unknown> = {};
let _effective: pino.Logger | null = null;
function eff(): pino.Logger {
    // Plan used `return (_effective ??= …)`; biome's noAssignInExpressions
    // blocks assignment-in-expression. Block form is semantically identical
    // (_effective is only ever null before first init — never undefined).
    if (_effective === null) {
        _effective = Object.keys(_base).length ? get().child(_base) : get();
    }

    return _effective;
}

export function setBaseBinding(b: Record<string, unknown>): void {
    _base = { ..._base, ...b };
    _effective = get().child(_base);
}

// Hand-coded stable facade. NOT a Proxy (pino .level/.bindings getter+setter
// and method count make Proxy traps fragile — see spec §3.1).
interface ScopedLogger {
    log: pino.Logger & { out: Out; tee: Out };
    out: Out;
}

export interface LoggerFacade {
    trace: pino.LogFn;
    debug: pino.LogFn;
    info: pino.LogFn;
    warn: pino.LogFn;
    error: pino.LogFn;
    fatal: pino.LogFn;
    child(bindings: pino.Bindings, options?: pino.ChildLoggerOptions): pino.Logger;
    get level(): string;
    set level(v: string);
    flush(): void;
    scoped(component: string, opts?: { level?: string; bindings?: Record<string, unknown> }): ScopedLogger;
}

export const logger: LoggerFacade = {
    trace: (...a: Parameters<pino.LogFn>) => eff().trace(...a),
    debug: (...a: Parameters<pino.LogFn>) => eff().debug(...a),
    info: (...a: Parameters<pino.LogFn>) => eff().info(...a),
    warn: (...a: Parameters<pino.LogFn>) => eff().warn(...a),
    error: (...a: Parameters<pino.LogFn>) => eff().error(...a),
    fatal: (...a: Parameters<pino.LogFn>) => eff().fatal(...a),
    child: (b: pino.Bindings, o?: pino.ChildLoggerOptions) => eff().child(b, o),
    // logger.level reads/writes the MUTABLE console threshold (consoleLevel),
    // not the pino root. Spec §3.1: the pino root must stay "trace" so the
    // file sink never starves. Proxying get().level would let callers raise
    // the root and silently drop debug/trace from the file (PR #176 t20).
    get level() {
        return consoleLevel;
    },
    set level(v: string) {
        setConsoleLevel(v as pino.LevelWithSilent);
    },
    flush: () => eff().flush(),
    scoped(component, opts) {
        const child = eff().child(
            { component, ...(opts?.bindings ?? {}) },
            opts?.level ? { level: opts.level } : undefined
        );
        // log.out/log.tee ALWAYS mirror with the component tag (ignores
        // configureOut.mirrorToLogger — "tee" means tee). The destructured
        // `out` is only-out (mirror "none"): clack/stdout, no debug mirror.
        const scopedOut = makeOut(component, "component", child);
        const logExt = child as pino.Logger & { out: Out; tee: Out };
        logExt.out = scopedOut;
        logExt.tee = scopedOut;

        return { log: logExt, out: makeOut(component, "none") };
    },
};

/**
 * Bridging stubs: the facade replaced the old mutable `let logger`/`let
 * consoleLog`, but configureLogger (2 ext callers) and getLogger (3 ext
 * callers — ApiClient, WebViewPool) must keep compiling through Phase 1.
 * Task 4 rewrites configureLogger to drive the console gate; here it only
 * records globalConfig (no rebuild — the facade singleton never rebuilds).
 */
export const configureLogger = (config: LoggerConfig): void => {
    globalConfig = { ...globalConfig, ...config };
    if (config.level) {
        // Drive the runtime console gate in place — the facade singleton is
        // never rebuilt, so this retroactively re-gates existing children.
        setConsoleLevel(config.level);
    }
    // Timestamp opts merged into globalConfig only take effect if set BEFORE
    // the first log (createLogger reads them lazily on first use).
};

/** Returns the underlying pino (now the lazy singleton). */
export function getLogger(): pino.Logger {
    return get();
}
