/** The one refusal of every benchmark here that must not open the user's own meetings. */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { env } from "@genesiscz/utils/env";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";

// The real paths, so a symlink to the user's home or store cannot pass as a scratch folder.
const placeOf = (path: string) => (existsSync(path) ? realpathSync(path) : path);

/** `GENESIS_TOOLS_HOME`, refused when it is unset or when it leads to the user's own home or meeting store. */
export function requireScratchHome(liveHome = homedir()): string {
    const home = env.get("GENESIS_TOOLS_HOME");
    if (!home) {
        throw new Error("Set GENESIS_TOOLS_HOME to a scratch copy: opening a meeting can write into its folder.");
    }

    const store = (root: string) => placeOf(genesisToolsDirIn(root, "meetings"));
    if (placeOf(home) === placeOf(liveHome) || store(home) === store(liveHome)) {
        throw new Error("Set GENESIS_TOOLS_HOME to a scratch copy: it leads to the user's home or meetings.");
    }

    return home;
}
