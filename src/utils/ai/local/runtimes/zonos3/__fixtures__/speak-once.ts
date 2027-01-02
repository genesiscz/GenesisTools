/** A process that speaks one sentence with the fake program and then ends, or stays until it is killed. */
import { env } from "@genesiscz/utils/env";
import { createZonos3Engine } from "../engine";
import { fakeStore } from "./fake-store";

const [dir, voice, then] = process.argv.slice(2);
const engine = createZonos3Engine({ store: fakeStore(dir!) });
await engine.speak({ text: "A sentence.", voice });
process.stdout.write("spoken\n");

if (then === "stay") {
    await Bun.sleep(Number(env.get("STAY_MS") ?? 60_000));
}
