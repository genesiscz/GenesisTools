import { protocolVersion } from "@app/recorder/lib/service-protocol";
import { canonicalAgent } from "@genesiscz/utils/agent/recipient";
import type { WatcherOptions } from "@genesiscz/utils/fs/watcher";
import { logger } from "@genesiscz/utils/logger";
import { setProcessScope } from "@genesiscz/utils/process/child-scope";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import type { ServiceEntry } from "@genesiscz/utils/rpc/service-entry";
import {
    launchService,
    type ServiceHost,
    type ServiceLaunch,
    startServiceHost,
} from "@genesiscz/utils/rpc/service-host";
import type { VerifiedCallerReads } from "@genesiscz/utils/rpc/verified-caller";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { pausedNow } from "../auto";
import { listClips } from "../clip";
import type { Actor } from "../decision";
import { clearHalfExports } from "../export-clip";
import { removeOldMovies } from "../old-movies";
import { clipsDir } from "../paths";
import { countDueViews } from "../publishers/view-counts";
import { readyMark } from "../stop-mark";
import { ONLY_HE } from "../work-here";
import { type Caller, callerBehind, refusal } from "./confirmed";
import { FolderWatch } from "./folder-watch";
import { clipsHandlers, type HandlerDeps, LIVE_DEPS, type ServiceParts } from "./handlers";
import { QUIET_MS } from "./job-rules";
import { JobStore, type SavedJob } from "./job-store";
import { JobQueue } from "./jobs";
import { type MacReader, readMacNow } from "./mac-now";
import { pageWork } from "./page-work";
import { PrepareRuns } from "./prepare-runs";
import { CLIPS_ERRORS, CLIPS_PROTOCOL, type ClipsMethod, clipsApi } from "./protocol";
import type { MacNow } from "./queue-rules";
import { resumeStudioOrders } from "./studio-handlers";

const { log } = logger.scoped("clips-service");

/** The service exits after this long with no window connected and no job. */
export const SERVICE_IDLE_MS = 10 * 60_000;

/** `<genesis-tools root>/clips-service`: service.json, the socket and the pid claim. */
export function clipsServiceDir(): string {
    return toolDataDir("clips-service");
}

export interface ClipsServiceOptions {
    dir?: string;
    idleMs?: number;
    checkEveryMs?: number;
    sourceRoot?: string;
    deps?: Partial<HandlerDeps>;
    /** How the process behind a connection is read; tests stand in for the system. */
    callerReads?: VerifiedCallerReads;
    /** What the queue knows of this Mac: the hour, the network, the disk. */
    mac?: MacReader;
    /** This process does nothing else, so all that it starts belongs to the clips. */
    ownsProcess?: boolean;
    /** What tells about files that other programs write; a test brings its own. */
    subscribe?: WatcherOptions["subscribe"];
    /** When the views that are due are looked for the first time; a service that only runs in a test does not look. */
    viewsAfterMs?: number;
    viewsEveryMs?: number;
}

export interface ClipsService {
    entry: ServiceEntry;
    jobs: JobQueue;
    stop(reason: string): void;
    stopped: Promise<string>;
}

export type ClipsServiceStart =
    | { status: "started"; service: ClipsService }
    | { status: "running"; entry: ServiceEntry };

/** What a person presses while something takes long, and what tells him how it goes. */
const AT_ONCE: ReadonlySet<string> = new Set<ClipsMethod>([
    ...(["queue.pause", "job.cancel", "job.first", "prepare.stop"] as const),
    ...(["work.get", "work.list", "job.list", "prepare.status"] as const),
    // These wait for a job or a site, and the page reads the rest of the recording meanwhile.
    ...(["recording.activity", "recording.stream", "publication.count"] as const),
]);

const MAC_MS = 3_000;
/** Soon after a window opened, and then once an hour. */
const VIEWS_AFTER_MS = 20_000;
const VIEWS_EVERY_MS = 60 * 60_000;

/** The queue looks after each change of a job, and the facts of the Mac cost two programs each time. */
function recently(read: () => Promise<MacNow>): MacReader {
    let known: { at: number; facts: Promise<MacNow> } | null = null;
    return {
        read: async () => {
            if (!known || Date.now() - known.at > MAC_MS) {
                known = { at: Date.now(), facts: read() };
            }

            return { ...(await known.facts), at: Date.now() };
        },
        forget: () => {
            known = null;
        },
    };
}

function once<T>(read: () => T): () => T {
    let known: { value: T } | null = null;
    return () => {
        known ??= { value: read() };
        return known.value;
    };
}

/** An agent is named with its harness. Somebody whom the system does not name counts as no person. */
const actorOf = ({ kind, name }: Caller): Actor => ({
    kind: kind === "person" ? "person" : "agent",
    name: kind === "person" ? null : (canonicalAgent(name) ?? name),
    session: null,
});

/** Where the recording of a job comes from, because a cut from YouTube is heavy. */
function siteOf({ job }: SavedJob): string | null {
    const { vodId, clipId } = job.target;
    return (
        vodId?.split("-")[0] ?? (clipId ? (listClips().find((clip) => clip.id === clipId)?.source.site ?? null) : null)
    );
}

export async function startClipsService(options: ClipsServiceOptions = {}): Promise<ClipsServiceStart> {
    let host: ServiceHost<object> | undefined;
    const changed: ServiceParts["changed"] = (change) => {
        host?.emit("changed", change);

        if (change.what === "clip" && change.id) {
            jobs.putOffExport(change.id, new Date(Date.now() + QUIET_MS));
        }
    };
    const mac = options.mac ?? recently(readMacNow);
    const jobs = new JobQueue({
        store: new JobStore(clipsDir("jobs")),
        mac: mac.read,
        siteOf,
        onChange: (job) => {
            host?.emit("job", job);
            changed({ what: "work", id: null });
        },
        clean: ({ job }) => {
            if (job.kind === "clip.export" && job.target.clipId) {
                clearHalfExports(job.target.clipId);
            }
        },
    });
    const outside = new FolderWatch((changes) => {
        for (const change of changes) {
            if (change.what === "work") {
                // The clock added a job, or somebody changed the limits of the night.
                mac.forget();
                jobs.look();
            }

            changed(change);
        }
    }, options.subscribe);
    const version = protocolVersion(clipsApi.methods.map((method) => method.name));
    const deps = { ...LIVE_DEPS, ...options.deps };
    const runs = new PrepareRuns({ jobs, deps: deps.prepare, changed, moved: (run) => host?.emit("prepare", run) });
    const table = clipsHandlers({ jobs, runs, changed, deps, version: () => version, mac });
    let unwatched: Promise<void> | undefined;
    const viewsEnd = new AbortController();
    let viewsTimer: ReturnType<typeof setTimeout> | undefined;
    const viewsLater = (ms: number) => {
        viewsTimer = setTimeout(async () => {
            // Read now: with no job in the line nobody looks at the Mac again, so an old "offline" would stay.
            const isOffline = await mac.read().then(
                ({ offline }) => offline,
                (error) => {
                    log.warn({ error }, "the network was not looked at, so no views are counted now");
                    return true;
                }
            );

            if (!isOffline) {
                await countDueViews({
                    read: deps.readViews,
                    signal: viewsEnd.signal,
                    counted: ({ channelId }) => changed({ what: "channels", id: channelId }),
                }).catch((error) => log.warn({ error }, "the views were not counted"));
            }

            // Once a day, and only when the person switched it on.
            await removeOldMovies({ signal: viewsEnd.signal })
                .then((gone) => {
                    for (const id of gone) {
                        changed({ what: "clip", id });
                    }
                })
                .catch((error) => log.warn({ error }, "old movies were not removed"));

            if (!viewsEnd.signal.aborted) {
                viewsLater(options.viewsEveryMs ?? VIEWS_EVERY_MS);
            }
        }, ms);
        viewsTimer.unref();
    };
    const start = await startServiceHost<object>({
        dir: options.dir ?? clipsServiceDir(),
        label: "clips service",
        logScope: "clips-service",
        protocol: CLIPS_PROTOCOL,
        state: () => ({}),
        call: ({ method, params, connection, context }) => {
            const caller = once(() => callerBehind(connection.peerPid, options.callerReads));
            const refused = refusal(method, params, caller);

            if (refused) {
                log.warn({ method, pid: connection.peerPid }, "a call that needs a person was refused");
                return Promise.reject(refused);
            }

            const by = () => actorOf(caller());
            // While he has stopped all work, only what he does himself starts a program or a load.
            let stopped: RpcError | undefined;
            const mayStart = () => {
                if ((jobs.macSeen()?.paused || pausedNow()) && caller().kind !== "person") {
                    stopped = new RpcError(CLIPS_ERRORS.refused, ONLY_HE);
                    throw stopped;
                }
            };
            return jobs.register
                .run({ ...pageWork(method, context.signal), mayStart }, (signal) =>
                    table.call(method, params, { signal, by })
                )
                .catch((error: unknown) => {
                    // What refused a program says so, not "is not a movie ffprobe can read".
                    throw stopped ?? error;
                });
        },
        // The window has one connection, and its calls take turns: Stop all waited there behind the page that it stops.
        ahead: (method) => AT_ONCE.has(method),
        idleMs: options.idleMs ?? SERVICE_IDLE_MS,
        checkEveryMs: options.checkEveryMs,
        keepAlive: {
            // What only waits is on the disk, and the clock starts a service again when it can go on.
            idle: () => jobs.busy() || jobs.canGoOn(),
            codeChange: () => {
                jobs.finishSteps();
                return jobs.busy();
            },
        },
        sourceRoot: options.sourceRoot,
        onStopping: () => {
            viewsEnd.abort();
            clearTimeout(viewsTimer);
            jobs.close();
            unwatched = outside.stop();
        },
    });

    if (start.status === "running") {
        return start;
    }

    host = start.host;
    readyMark();

    if (options.ownsProcess) {
        // What starts outside of a job and of a call, such as at the start of the service, ends with Stop all too.
        setProcessScope(jobs.register.strays);
    }

    // Only the one service that runs may touch what an ended one left.
    jobs.open();
    await resumeStudioOrders(jobs).catch((error) =>
        log.warn({ error }, "the open orders of the Studio could not go on")
    );
    await outside.start();
    const viewsAfter = options.viewsAfterMs ?? (options.ownsProcess ? VIEWS_AFTER_MS : undefined);

    if (viewsAfter !== undefined) {
        viewsLater(viewsAfter);
    }

    log.info({ methods: table.methods.length }, "clips service methods");
    // Who waits for the end may delete the folder then, and Linux cannot let go of a folder that is gone.
    const stopped = host.stopped.then(async (reason) => {
        await unwatched;
        return reason;
    });
    return {
        status: "started",
        service: { entry: host.entry, jobs, stop: host.stop, stopped },
    };
}

/** Starts the Clips service in its own process, or answers the one that runs. */
export function launchClipsService(): Promise<ServiceLaunch> {
    return launchService({
        dir: clipsServiceDir(),
        command: ["clips", "serve"],
        gates: toolDataDir("clips", "start-gates"),
        label: "clips service",
        logScope: "clips-service",
    });
}
