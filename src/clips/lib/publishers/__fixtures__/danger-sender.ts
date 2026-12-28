import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { runDuePosts } from "../plan-run";
import { type PostRequest, previewPost } from "../post-preview";
import { startPost } from "../posting";
import { fakePosting, type SharedWorld } from "../test-posting";

// A process that sends, as the terminal or the clock without a service does, so that a test can kill it or race it.
const world: SharedWorld = SafeJSON.parse(process.env.DANGER_WORLD ?? "null", { strict: true });
const asked: PostRequest | null = SafeJSON.parse(process.argv[2] ?? "null", { strict: true });

if (!env.tools.getHome() || !world) {
    throw new Error("This runs only with a test home");
}

const { deps } = fakePosting({}, world, world.base);
const run = { signal: new AbortController().signal, progress: () => {} };

if (asked) {
    const { preview } = await previewPost(deps, asked, run.signal);
    await startPost(deps, { ...asked, fingerprint: preview.fingerprint }, run);
} else {
    await runDuePosts(deps, run);
}
