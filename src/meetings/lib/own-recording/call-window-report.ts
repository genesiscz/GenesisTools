import { writeFileSync } from "node:fs";
import { abortableSleep } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import type { CallFacts } from "@genesiscz/utils/meetings/call-reading";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import { z } from "zod";
import {
    type CallApp,
    type CallWindowPort,
    type CallWindowState,
    callFactsOf,
    NativeCallWindow,
    platformsOfApp,
    runningCall,
    type WindowTree,
} from "./call-window";
import { ClassChanges } from "./observe";
import { TreeMask } from "./tree-mask";

export const MAX_WATCH_SEC = 600;
/** A dump keeps a tree each time the reading changes, up to this many. */
const MAX_DUMPED_TREES = 40;
const READ_TIMEOUT_MS = 5_000;

export const callWindowOptionsSchema = z
    .object({
        /** Read this app instead of the one that uses the microphone. */
        pid: z.number().int().positive().optional(),
        /** Read once a second for this long, and report each change. One reading without it. */
        seconds: z.number().int().min(1).max(MAX_WATCH_SEC).optional(),
        /** Write the shape of the trees here, with every private word replaced. */
        dump: z.string().min(1).optional(),
    })
    .strict();
export type CallWindowOptions = z.infer<typeof callWindowOptionsSchema>;

export interface CallWindowReport {
    /** Null: no app of a known platform uses the microphone (or the app of `pid` belongs to none). */
    platform: MeetingPlatformId | null;
    app?: string;
    pid?: number;
    /** The apps that use a microphone now, whatever they are. */
    microphone: string[];
    /** Each reading that differs from the one before; `facts` null: the app's windows show no call. */
    readings: Array<{ atSec: number; facts: CallFacts | null }>;
    windows: CallWindowState[];
    nodes?: number;
    ms?: number;
    /** Which limit cut the last tree. */
    cut?: string;
    /** The class names that came and went, most often first: a speaker mark is among them. */
    changedClasses: Array<{ className: string; changes: number }>;
    dump?: string;
}

async function appToRead(port: CallWindowPort, pid: number | undefined): Promise<CallApp | undefined> {
    if (pid === undefined) {
        return runningCall(port);
    }

    const { bundleId } = await port.tree({ pid, windowIds: [], timeoutMs: READ_TIMEOUT_MS });
    const platform = platformsOfApp(bundleId)[0];
    return platform && { platform: platform.id, observer: platform.observer, pid, bundleId };
}

/**
 * What the reader sees in the running call now. It reads and saves nothing, except the file that `dump` names. A
 * reading comes from the same parser as a recording's own.
 */
export async function readCallWindow(
    input: CallWindowOptions & { signal?: AbortSignal; onReading?: (atSec: number, facts: CallFacts | null) => void },
    port: CallWindowPort = new NativeCallWindow()
): Promise<CallWindowReport> {
    const { signal, onReading, ...options } = input;
    const { pid, seconds, dump } = callWindowOptionsSchema.parse(options);

    try {
        const microphone = [
            ...new Set((await port.inputs()).map((one) => one.app ?? one.bundleId ?? `pid ${one.pid}`)),
        ];
        const app = await appToRead(port, pid);

        if (!app) {
            return {
                platform: null,
                ...(pid ? { pid } : {}),
                microphone,
                readings: [],
                windows: [],
                changedClasses: [],
            };
        }

        const readings: CallWindowReport["readings"] = [];
        const trees: WindowTree[] = [];
        const classes = new ClassChanges();
        const started = Date.now();
        let read: WindowTree;
        let last: string | undefined;

        for (;;) {
            read = await port.tree({ pid: app.pid, url: app.observer.url, timeoutMs: READ_TIMEOUT_MS });
            const facts = callFactsOf(app.observer, read);
            const atSec = Math.round((Date.now() - started) / 100) / 10;
            const key = SafeJSON.stringify(facts);
            classes.note(read.windows);

            if (key !== last) {
                last = key;
                readings.push({ atSec, facts });
                onReading?.(atSec, facts);

                if (trees.length < MAX_DUMPED_TREES) {
                    trees.push(read);
                }
            }

            if (seconds === undefined || signal?.aborted || Date.now() - started >= seconds * 1000) {
                break;
            }

            // A stop ends the wait, and the report covers what was read until then.
            await abortableSleep(1000, signal).catch((error: unknown) => {
                if (!signal?.aborted) {
                    throw error;
                }
            });

            // The next read can take its whole timeout, so a stop during the wait ends here.
            if (signal?.aborted) {
                break;
            }
        }

        if (dump) {
            writeFileSync(dump, `${SafeJSON.stringify(dumped(app.platform, trees), null, 2)}\n`, { mode: 0o600 });
        }

        return {
            platform: app.platform,
            app: app.app ?? app.bundleId,
            pid: app.pid,
            microphone,
            readings,
            windows: read.windowStates,
            nodes: read.nodes,
            ms: read.ms,
            ...(read.cut ? { cut: read.cut } : {}),
            changedClasses: classes.top(),
            ...(dump ? { dump } : {}),
        };
    } finally {
        port.close();
    }
}

/** A fixture: the trees with their window states, so a test runs the parser on them as the reader does. */
function dumped(platform: MeetingPlatformId, trees: readonly WindowTree[]) {
    const masked = new TreeMask().trees(trees);
    return {
        version: 1,
        platform,
        trees: masked.map((tree, index) => ({
            ...tree,
            windowIds: trees[index]!.windowIds.map((_, at) => at + 1),
            windowStates: trees[index]!.windowStates,
        })),
    };
}
