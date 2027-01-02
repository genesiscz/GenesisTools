import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { ordersDir } from "@genesiscz/utils/ai/media/store";
import { withTimeout } from "@genesiscz/utils/async";
import { createWatcher, type WatcherOptions, type WatcherSubscription } from "@genesiscz/utils/fs/watcher";
import { logger } from "@genesiscz/utils/logger";
import { isOwnWrite } from "../json-file";
import { clipsDir } from "../paths";
import type { Changed } from "./protocol";

const { log } = logger.scoped("clips-service");

/** Writes this close together are one change: a command writes three files of a clip. */
const COALESCE_MS = 300;
/** The service ends without the answer of the system after this. */
const LET_GO_MS = 3_000;

/** What a write in the clips folder changes, in the words of the event "changed". Undefined: nothing that a window shows. */
export function changeOfPath(path: string): Changed | undefined {
    const [root, id, file, ...rest] = path.split(/[/\\]/);

    if (!path.endsWith(".json") || path.split(/[/\\]/).some((part) => part.startsWith("."))) {
        return undefined;
    }

    if (root === "clips" && file) {
        // The levels are written by the page that shows them.
        return file.endsWith(".levels.json") ? undefined : { what: file === "posts" ? "post" : "clip", id: id ?? null };
    }

    if (root === "vods" && file && rest.length === 0) {
        return { what: "recording", id: id ?? null };
    }

    // The plan, its steps and the edit over the whole, which the editor writes. A rendered part tells its own job.
    if (root === "compilations" && file && rest.length === 0) {
        return { what: "compilation", id: id ?? null };
    }

    // The script of a video, which an agent writes while the page is open, and the kinds of videos.
    if (root === "studio" && file === "video.json") {
        return { what: "studio", id: id ?? null };
    }

    if (root === "series" && file === "series.json") {
        return { what: "studio", id: null };
    }

    if (root === "streamers" && id && !file) {
        return { what: "streamer", id: id.slice(0, -".json".length) };
    }

    const known: Partial<Record<string, Changed["what"]>> = {
        ...{
            jobs: "work",
            prepared: "clip",
            "channels.json": "channels",
            "effects.json": "effects",
            "taste.json": "effects",
            "config.json": "work",
            "stopped.json": "work",
        },
    };
    const what = root && known[root];
    return what ? { what, id: null } : undefined;
}

/** What a write in the folder of the orders changes: a voice or a picture that a command ordered for a video. */
export function changeOfOrder(path: string): Changed | undefined {
    return /^mo_\w+\.json$/.test(path) ? { what: "studio", id: null } : undefined;
}

interface Watched {
    dir: () => string;
    changeOf: (path: string) => Changed | undefined;
}

const WATCHED: readonly Watched[] = [
    { dir: () => clipsDir(), changeOf: changeOfPath },
    { dir: ordersDir, changeOf: changeOfOrder },
];

/**
 * Hears what other programs write: a command in the terminal, an agent, the clock. Only .json files, because one growing
 * movie makes hundreds of events.
 */
export class FolderWatch {
    private readonly subscriptions: WatcherSubscription[] = [];

    constructor(
        private readonly heard: (changes: Changed[]) => void,
        /** The event source; a test brings its own, because the system delivers late on a loaded Mac. */
        private readonly subscribe?: WatcherOptions["subscribe"],
        private readonly letGoMs = LET_GO_MS
    ) {}

    async start(): Promise<void> {
        await Promise.all(WATCHED.map((folder) => this.watch(folder)));
    }

    async stop(): Promise<void> {
        const ended = await Promise.allSettled(
            this.subscriptions.map(async (one) => withTimeout(Promise.resolve(one.unsubscribe()), this.letGoMs))
        );

        for (const end of ended) {
            if (end.status === "rejected") {
                log.warn({ error: end.reason }, "the watch of a folder did not end, most likely because it is gone");
            }
        }
    }

    private async watch({ dir, changeOf }: Watched): Promise<void> {
        try {
            mkdirSync(dir(), { recursive: true });
            // The system names the real folder, also when the home is a link.
            const root = realpathSync(dir());
            const changeAt = (path: string) => {
                const inside = relative(root, path);
                return isAbsolute(inside) || inside.startsWith("..") ? undefined : changeOf(inside);
            };
            const subscription = await createWatcher(
                root,
                // What the service writes itself it tells itself.
                (events) =>
                    this.tell(
                        events.flatMap(({ path }) =>
                            isOwnWrite(join(dir(), relative(root, path))) ? [] : (changeAt(path) ?? [])
                        )
                    ),
                {
                    debounceMs: COALESCE_MS,
                    ignorePatterns: ["**/.*", "**/*.mp4", "**/*.part", "**/*.jsonl", "**/snap/**"],
                    filter: ({ path }) => changeAt(path) !== undefined,
                    ...(this.subscribe ? { subscribe: this.subscribe } : {}),
                }
            );
            this.subscriptions.push(subscription);
        } catch (error) {
            log.warn({ error, dir: dir() }, "a folder is not watched, so a window hears only what this service does");
        }
    }

    /** Each change once, however many files it wrote. */
    private tell(changes: readonly Changed[]): void {
        const news = new Map(changes.map((change) => [`${change.what} ${change.id ?? ""}`, change]));

        if (news.size > 0) {
            this.heard([...news.values()]);
        }
    }
}
