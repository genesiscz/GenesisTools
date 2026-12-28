/** What the dashboard's supervisor and its worker tell each other. */

export type ToSupervisor =
    | { type: "loaded"; folders: string[] }
    | { type: "listening" }
    | { type: "stopped" }
    /** Requests come in; the memory the worker holds now. */
    | { type: "seen"; rss: number };

export type ToWorker = { type: "listen" } | { type: "stop" };

/** The worker reports requests at most once in this time, and only then newer code is looked for. */
export const SEEN_EVERY_MS = 30_000;

/** The folders directly under the repository's `src/` that hold these modules. */
export function sourceFolders(modules: readonly string[]): string[] {
    const folders = new Set<string>();

    for (const path of modules) {
        const folder = path.includes("node_modules") ? undefined : /[/\\]src[/\\]([^/\\]+)[/\\]/.exec(path)?.[1];

        if (folder !== undefined) {
            folders.add(folder);
        }
    }

    return [...folders].sort();
}
