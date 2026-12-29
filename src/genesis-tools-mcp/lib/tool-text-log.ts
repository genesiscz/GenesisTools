import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentCaller, getAgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ToolEntry } from "@genesiscz/utils/mcp/tool-entry";
import { appendFeedEvent } from "@genesiscz/utils/storage/locked-document";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { FABLE_REPLACE_CLI_PATH } from "./tools/genesis-replace";

const log = logger.child({ component: "genesis-tools-mcp:tool-text" });
const TOOL = "genesis_replace";
const PLUGIN_MANIFEST = join(dirname(FABLE_REPLACE_CLI_PATH), "..", "..", "..", ".claude-plugin", "plugin.json");

export interface ToolTextRow {
    ts: string;
    session: string | null;
    agent: string;
    pid?: number;
    tool: string;
    /** The first eight hex digits of the hash over the description and the input schema. */
    text: string;
    /** The plugin version at that time, for a reader; `text` is what tells two texts apart. */
    version?: string;
}

export const toolTextLogPath = (): string => genesisToolsDir("fable-replace", "tool-text.jsonl");

export const toolTextId = ({ description, inputSchema }: Pick<ToolEntry, "description" | "inputSchema">): string =>
    createHash("sha256")
        .update(SafeJSON.stringify([description, inputSchema], { strict: true }))
        .digest("hex")
        .slice(0, 8);

const pluginVersion = (): string | undefined => {
    try {
        const manifest: { version?: string } = SafeJSON.parse(readFileSync(PLUGIN_MANIFEST, "utf8"), { strict: true });
        return manifest.version;
    } catch (err) {
        log.debug({ err }, "no plugin version for the tool text log");
        return undefined;
    }
};

/**
 * Records which text of genesis_replace a session was given. The code of the tool changes for every session at once,
 * but a session keeps the text of its last `tools/list` until it connects again, so the effect of a new text can only
 * be measured by session. Never fails the listing.
 */
export function recordToolText(registry: Record<string, ToolEntry>): void {
    const entry = registry[TOOL];
    if (!entry) {
        return;
    }

    const caller = currentCaller();
    // A stdio server belongs to one session, so its own environment names it.
    const { sessionId, agent } = caller ?? getAgentRuntimeContext();
    const row: ToolTextRow = {
        ts: new Date().toISOString(),
        session: sessionId,
        agent,
        ...(caller?.pid ? { pid: caller.pid } : {}),
        tool: TOOL,
        text: toolTextId(entry),
        version: pluginVersion(),
    };
    appendFeedEvent(toolTextLogPath(), { ...row }, (error) => log.warn({ error }, "the tool text row was not written"));
}
