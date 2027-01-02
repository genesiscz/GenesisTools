import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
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

    if (root === "streamers" && id && !file) {
        return { what: "streamer", id: id.slice(0, -".json".length) };
    }

    // One kind of video: series/<id>/series.json.
    if (root === "series" && id && file && rest.length === 0) {
        return { what: "studio", id: null };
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

/**
 * Hears what other programs write: a command in the terminal, an agent, the clock. Only .json files, because one growing
 * movie makes hundreds of events.
 */
export class FolderWatch {
    private subscription: WatcherSubscription | undefined;
    private root = "";

    constructor(
        private readonly heard: (changes: Changed[]) => void,
        /** The event source; a test brings its own, because the system delivers late on a loaded Mac. */
        private readonly subscribe?: WatcherOptions["subscribe"],
        private readonly letGoMs = LET_GO_MS
    ) {}

    async start(): Promise<void> {
        mkdirSync(clipsDir(), { recursive: true });
        // The system names the real folder, also when the home is a link.
        this.root = realpathSync(clipsDir());

        try {
            this.subscription = await createWatcher(this.root, (events) => this.tell(events.map(({ path }) => path)), {
                debounceMs: COALESCE_MS,
                ignorePatterns: ["**/.*", "**/*.mp4", "**/*.part", "**/*.jsonl", "**/snap/**"],
                filter: ({ path }) => this.changeOf(path) !== undefined,
                ...(this.subscribe ? { subscribe: this.subscribe } : {}),
            });
        } catch (error) {
            log.warn({ error }, "the clips folder is not watched, so a window hears only what this service does");
        }
    }

    async stop(): Promise<void> {
        try {
            await withTimeout(Promise.resolve(this.subscription?.unsubscribe()), this.letGoMs);
        } catch (error) {
            log.warn({ error }, "the watch of the clips folder did not end, most likely because the folder is gone");
        }
    }

    private changeOf(path: string): Changed | undefined {
        const inside = relative(this.root, path);
        return isAbsolute(inside) || inside.startsWith("..") ? undefined : changeOfPath(inside);
    }

    private tell(paths: readonly string[]): void {
        const news = new Map<string, Changed>();

        for (const path of paths) {
            const change = this.changeOf(path);

            // What the service writes itself it tells itself.
            if (change && !isOwnWrite(clipsDir(relative(this.root, path)))) {
                news.set(`${change.what} ${change.id ?? ""}`, change);
            }
        }

        if (news.size > 0) {
            this.heard([...news.values()]);
        }
    }
}
