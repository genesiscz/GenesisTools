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
export function sourceFolders(modules: readonly string[], root: string): string[] {
    const folders = new Set<string>();
    const prefix = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/src/`;

    for (const path of modules) {
        // From the root on: a checkout below a folder named `src` has that word in every path before the repository's.
        const module = path.replaceAll("\\", "/");
        const inside = module.startsWith(prefix) && !module.includes("node_modules");
        const rest = inside ? module.slice(prefix.length).split("/") : [];
        const folder = rest.length > 1 ? rest[0] : undefined;

        if (folder !== undefined) {
            folders.add(folder);
        }
    }

    return [...folders].sort();
}
