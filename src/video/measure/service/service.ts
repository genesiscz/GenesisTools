import { mkdirSync, realpathSync } from "node:fs";
import { extname, relative, sep } from "node:path";
import { toRpcTable } from "@genesiscz/utils/api-descriptor";
import { createWatcher, type WatcherOptions, type WatcherSubscription } from "@genesiscz/utils/fs/watcher";
import { logger } from "@genesiscz/utils/logger";
import { JSON_RPC_ERRORS, RpcError } from "@genesiscz/utils/rpc/errors";
import {
    launchService,
    type ServiceEntry,
    type ServiceHost,
    type ServiceLaunch,
    startServiceHost,
} from "@genesiscz/utils/rpc/service-host";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { existing, MEASURE_METHODS, openFor } from "../api";
import { READOUT } from "../name";
import { measureRoot, saveAnalysis } from "../store";
import { lanesOf, viewOf } from "../view";
import { commandTable, READOUT_PROTOCOL, type ReadoutEvent, SERVICE_METHODS, WINDOW_METHODS } from "./protocol";
import { Runs } from "./runs";

const { log } = logger.scoped("readout-service");

/** The service exits after this long with no window and no measurement. */
const IDLE_MS = 10 * 60_000;
/** A run writes several files at its end; together they are one change. */
const COALESCE_MS = 300;

export const readoutServiceDir = (): string => toolDataDir("video", "readout-service");

export interface ReadoutServiceOptions {
    dir?: string;
    idleMs?: number;
    checkEveryMs?: number;
    sourceRoot?: string;
    /** Where file events come from; a test brings its own. */
    subscribe?: WatcherOptions["subscribe"];
}

export interface ReadoutService {
    entry: ServiceEntry;
    stop(reason: string): void;
    stopped: Promise<string>;
}

export type ReadoutServiceStart =
    | { status: "started"; service: ReadoutService }
    | { status: "running"; entry: ServiceEntry };

/** What the command line says of an error is a sentence for a person, so the window gets the same one. */
const asRefusal = (error: unknown): RpcError =>
    error instanceof RpcError
        ? error
        : new RpcError(JSON_RPC_ERRORS.internal, error instanceof Error ? error.message : String(error));

export async function startReadoutService({
    dir = readoutServiceDir(),
    idleMs = IDLE_MS,
    checkEveryMs,
    sourceRoot,
    subscribe,
}: ReadoutServiceOptions = {}): Promise<ReadoutServiceStart> {
    let host: ServiceHost<Record<string, never>> | undefined;
    const emit = (event: ReadoutEvent, params: Record<string, unknown>): void => host?.emit(event, params);
    const runs = new Runs((run) => emit("run", run));
    const changed = (analysis: string | null): void => emit("changed", { analysis });
    const windowTable = toRpcTable(
        { methods: WINDOW_METHODS },
        {
            hello: ({ protocol }) => {
                if (protocol !== READOUT_PROTOCOL) {
                    throw new RpcError(
                        JSON_RPC_ERRORS.invalidRequest,
                        `The service of ${READOUT.title} speaks protocol ${READOUT_PROTOCOL}, and this window ${protocol}`
                    );
                }

                return { protocol: READOUT_PROTOCOL, methods: SERVICE_METHODS.map(({ name }) => name) };
            },
            view: ({ analysis }) => ({ ...viewOf(existing(analysis)), run: runs.of(analysis) }),
            lanes: ({ analysis, from, to }) => lanesOf(existing(analysis), { fromSec: from, toSec: to }),
            open: async ({ path }) => {
                const analysis = await openFor({ target: path });
                saveAnalysis(analysis);
                changed(analysis.id);
                return { analysis: analysis.id };
            },
            start: async ({ target, kind, ...opening }) => {
                const analysis = await openFor({ target, ...opening });
                saveAnalysis(analysis);
                return runs.start(analysis.id, kind, (context) =>
                    commandTable.call(`${READOUT.command}_${kind}`, { target: analysis.id }, context)
                );
            },
            stop: ({ analysis }) => ({ stopped: runs.stop(analysis) }),
        }
    );
    const writes = new Set<string>(MEASURE_METHODS.filter(({ effect }) => effect !== "read").map(({ name }) => name));
    let watch: WatcherSubscription | undefined;
    const start = await startServiceHost<Record<string, never>>({
        dir,
        label: "readout service",
        logScope: "readout-service",
        protocol: READOUT_PROTOCOL,
        state: () => ({}),
        idleMs,
        checkEveryMs,
        sourceRoot,
        keepAlive: { idle: () => runs.isBusy, codeChange: () => runs.isBusy },
        call: async ({ method, params, context }) => {
            try {
                if (windowTable.has(method)) {
                    return await windowTable.call(method, params, undefined);
                }

                if (method === "readout_forget" && runs.of(targetIn(params))?.state === "running") {
                    throw new Error("It is being measured. Stop that first.");
                }

                const answer = await commandTable.call(method, params, { signal: context.signal });

                if (writes.has(method)) {
                    changed(analysisIn(answer));
                }

                return answer;
            } catch (error) {
                throw asRefusal(error);
            }
        },
        onStopping: () => {
            runs.stopAll();
            void watch?.unsubscribe();
        },
    });

    if (start.status === "running") {
        return start;
    }

    host = start.host;
    watch = await watchAnalyses(changed, subscribe);
    return {
        status: "started",
        service: { entry: host.entry, stop: (reason) => host?.stop(reason), stopped: host.stopped },
    };
}

const targetIn = (params: unknown): string =>
    typeof params === "object" && params !== null && "target" in params ? String(params.target) : "";

const analysisIn = (answer: unknown): string | null =>
    typeof answer === "object" && answer !== null && "id" in answer && typeof answer.id === "string" ? answer.id : null;

/** What a command in a terminal or an agent writes, a window hears too. */
async function watchAnalyses(
    changed: (analysis: string | null) => void,
    subscribe?: WatcherOptions["subscribe"]
): Promise<WatcherSubscription | undefined> {
    mkdirSync(measureRoot(), { recursive: true });
    // The system names the real folder, also when the home is a link.
    const root = realpathSync(measureRoot());
    const analysisOf = (path: string): string | null => {
        const [id, file, ...rest] = relative(root, path).split(sep);
        // A removal moves the whole folder away, so the system names the folder and no file in it.
        const isFolder = file === undefined && extname(id) === "";
        return isFolder || (file?.endsWith(".json") && rest.length === 0) ? id : null;
    };

    try {
        return await createWatcher(
            root,
            (events) => {
                for (const id of new Set(events.flatMap(({ path }) => analysisOf(path) ?? []))) {
                    changed(id);
                }
            },
            {
                debounceMs: COALESCE_MS,
                ignorePatterns: ["**/.*", "**/sensed/**", "**/judge/**", "**/report/**", "**/film/**"],
                filter: ({ path }) => analysisOf(path) !== null,
                ...(subscribe ? { subscribe } : {}),
            }
        );
    } catch (error) {
        log.warn({ error, root }, "the analyses are not watched, so a window hears only what this service does");
        return undefined;
    }
}

/** Starts the service in its own process, or answers the one that runs. */
export function launchReadoutService(): Promise<ServiceLaunch> {
    return launchService({
        dir: readoutServiceDir(),
        command: ["video", READOUT.command, "serve"],
        gates: toolDataDir("video", "start-gates"),
        label: "readout service",
        logScope: "readout-service",
    });
}
