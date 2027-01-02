import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { madeView } from "../test-view";

/** `bun src/video/measure/service/__fixtures__/write.ts`: the answer that the tests of the window and its pictures read. */
await Bun.write(join(import.meta.dir, "view.json"), `${SafeJSON.stringify(madeView(), null, 1)}\n`);
