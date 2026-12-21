/** The engine's doors to the world, so tests can stand in for GitHub, the disk and the clock. */
import { defaultReviewCommentClient } from "@app/github/lib/review-comments";
import { fileLedger, type RoundLedger } from "./ledger";
import type { GraphqlClient } from "./threads";

export interface RoundIO {
    client: GraphqlClient;
    ledger: RoundLedger;
    now(): number;
    sleep(ms: number): Promise<void>;
}

export function defaultRoundIO({ repo, pr }: { repo: string; pr: number }): RoundIO {
    return {
        client: defaultReviewCommentClient(),
        ledger: fileLedger(repo, pr),
        now: Date.now,
        sleep: (ms) => Bun.sleep(ms),
    };
}
