export const PAIR_WINDOW_MS = 10 * 60_000;
const PAIR_ATTEMPTS = 5;
const PAIR_ADDRESS_LIMIT = 10_000;

/** Pairing attempts per client address in a sliding window, with a cap on the addresses it remembers. */
export class PairRateLimit {
    private readonly entries = new Map<string, number[]>();
    private reapAt = 0;
    private readonly attempts: number;

    /** `attempts`: tries per address in the window; a budget that many callers share needs more than one person's. */
    constructor(options: { attempts?: number } = {}) {
        this.attempts = options.attempts ?? PAIR_ATTEMPTS;
    }

    allow(address: string | undefined): boolean {
        const key = address ?? "unknown";
        const now = Date.now();
        const cutoff = now - PAIR_WINDOW_MS;
        if (now >= this.reapAt) {
            for (const [entry, times] of this.entries) {
                if ((times.at(-1) ?? 0) <= cutoff) {
                    this.entries.delete(entry);
                }
            }

            this.reapAt = Math.min(
                now + PAIR_WINDOW_MS,
                ...[...this.entries.values()].map((times) => (times.at(-1) ?? now) + PAIR_WINDOW_MS)
            );
        }

        const previous = this.entries.get(key);
        if (!previous && this.entries.size >= PAIR_ADDRESS_LIMIT) {
            return false;
        }

        const recent = previous?.filter((at) => at > cutoff) ?? [];
        if (recent.length >= this.attempts) {
            return false;
        }

        this.entries.set(key, [...recent, now]);
        return true;
    }
}
