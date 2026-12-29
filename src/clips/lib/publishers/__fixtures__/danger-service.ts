import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { startClipsService } from "../../service/service";
import { fakePosting, type SharedWorld } from "../test-posting";

// The clips service as a process of its own, against the fake sites of the test that starts it, so that it can be killed.
const [dir] = process.argv.slice(2);
const world: SharedWorld = SafeJSON.parse(process.env.DANGER_WORLD ?? "null", { strict: true });

if (!env.tools.getHome() || !world) {
    throw new Error("This runs only with a test home");
}

const start = await startClipsService({ dir, idleMs: 0, deps: { posting: fakePosting({}, world, world.base).deps } });

if (start.status === "started") {
    process.stdout.write("ready\n");
    await start.service.stopped;
}
