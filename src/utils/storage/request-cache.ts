import { createHash } from "node:crypto";
import { cached } from "./cache-flag";
import { Storage } from "./storage";

/** An answer that never changes (an archived order): cached for about a century. */
export const FOREVER_SECONDS = 100 * 365 * 24 * 3600;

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
     * `derived` says it only combines other cached calls (a query resolved through a cached search).
     */
    async get<T>(opts: {
        key: string;
        maxAgeSeconds?: number;
        derived?: boolean;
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
            key: this.pathOf(opts.key),
            maxAgeSeconds: this.enabled ? opts.maxAgeSeconds : 0,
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

    private pathOf(key: string): string {
        const hash = createHash("sha256").update(key).digest("hex");
        return `${this.folder}/${hash.slice(0, 2)}/${hash}.json`;
    }
}
