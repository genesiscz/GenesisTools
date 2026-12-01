import { toolDataDir } from "@genesiscz/utils/storage/root";

/**
 * `~/.genesis-tools/hub/server/hub.sock` (0600), in a folder of its own (0700), so the server never changes the
 * mode of a folder other tools share. GenesisKit's ToolsServerClient uses the same path.
 */
export function hubServerSocketPath(): string {
    return toolDataDir("hub", "server", "hub.sock");
}

/**
 * The folder the server process works in: its own, always there and always empty. The server lives for hours, and
 * the folder its starter worked in may not (the daemon removes a run's folder when the run ends).
 */
export function hubServerWorkingDir(): string {
    return toolDataDir("hub", "server", "cwd");
}
