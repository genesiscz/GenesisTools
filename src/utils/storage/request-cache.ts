import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cached } from "./cache-flag";
import { Storage } from "./storage";

/** An answer that never changes (an archived order): cached for about a century. */
export const FOREVER_SECONDS = 100 * 365 * 24 * 3600;
/** The sub-folder of the personal answers (a signed-in account's lists and orders), written owner-only. */
const PERSONAL_FOLDER = "personal";
const PERSONAL_FILE_MODE = 0o600;

export interface RequestCacheStats {
    /** Requests that went to the network. */
    requests: number;
    /** Answers served from the disk cache. */
    cacheHits: number;
}

/**
 * The disk cache and the request counter of one tool's HTTP client, for one run. Each call names its own age limit,
 * because the answers of one site age differently (a listing in an hour, an archived order never). `enabled = false`
 * (a `--no-cache` run) fetches every answer fresh and still stores it, so the next run can use it.
 */
export class RequestCache {
    readonly stats: RequestCacheStats = { requests: 0, cacheHits: 0 };
    enabled = true;
    private readonly storage: Storage;

    constructor(
        tool: string,
        private readonly folder = "http"
    ) {
        this.storage = new Storage(tool);
    }

    /**
     * `fetch()`, or the stored answer of `key` at most `maxAgeSeconds` old. Without `maxAgeSeconds` the answer is
     * neither read nor stored (a personal or moving answer). Every `fetch()` counts as one request, unless
     * `derived` says it only combines other cached calls (a query resolved through a cached search). `personal` marks an
     * answer of a signed-in account: it is stored with mode 0600 under `<folder>/personal/`, which `clearPersonal()`
     * removes.
     */
    async get<T>(opts: {
        key: string;
        maxAgeSeconds?: number;
        derived?: boolean;
        personal?: boolean;
        fetch: () => Promise<T>;
    }): Promise<T> {
        const fetch = async () => {
            if (!opts.derived) {
                this.stats.requests++;
            }

            return opts.fetch();
        };

        if (opts.maxAgeSeconds === undefined) {
            return fetch();
        }

        const { value, hit } = await cached({
            storage: this.storage,
            key: this.pathOf(opts.key, opts.personal),
            maxAgeSeconds: this.enabled ? opts.maxAgeSeconds : 0,
            fileMode: opts.personal ? PERSONAL_FILE_MODE : undefined,
            fetch,
        });
        if (hit && !opts.derived) {
            this.stats.cacheHits++;
        }

        return value;
    }

    /** `requests: 3 (cache hits: 2)`. */
    summary(): string {
        return `requests: ${this.stats.requests} (cache hits: ${this.stats.cacheHits})`;
    }

    /** Removes every personal answer (at sign-out). True when there were any. */
    clearPersonal(): boolean {
        const dir = join(this.storage.getCacheDir(), this.folder, PERSONAL_FOLDER);
        if (!existsSync(dir)) {
            return false;
        }

        rmSync(dir, { recursive: true, force: true });
        return true;
    }

    private pathOf(key: string, personal = false): string {
        const hash = createHash("sha256").update(key).digest("hex");
        return `${this.folder}/${personal ? `${PERSONAL_FOLDER}/` : ""}${hash.slice(0, 2)}/${hash}.json`;
    }
}
