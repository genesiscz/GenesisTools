import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { asSwitch, type HookConfigSection, partOf } from "@genesiscz/utils/agents/hooks/config-section";
import {
    ACCOUNT_PROVIDER_ALIASES,
    type AccountProviderAlias,
    byHarness,
    type PerHarness,
} from "@genesiscz/utils/ai/providers/alias-list";
import { harnessHooks } from "@genesiscz/utils/ai/providers/harness-hooks";
import { SafeJSON } from "@genesiscz/utils/json";
import { claudeJsonPath, nativeHomePath } from "@genesiscz/utils/providers/session-paths";

/**
 * One line a Claude Code subagent gets when it starts: edit with `genesis_replace`. A subagent does not read the
 * MCP tool list the way the main agent is told about it, and most that were not told never used the tool.
 * Nested by harness: only one whose `subagentStart` hook reaches the subagent can have it on.
 */
export interface ReplaceNudgeConfig {
    harnesses: PerHarness<{ subagentStart: boolean }>;
}

const SERVER = "genesis-tools";
const TOOL = `mcp__${SERVER}__genesis_replace`;

/** The leading marker is what a transcript reader searches for (session-analyzer `edit-habits`); keep it first. */
export const REPLACE_NUDGE_TEXT = `[genesis_replace] Edit files with ${TOOL}: one verified call takes edits of many files, also code moves and import lines. Its description is worth one read.`;

const HARNESS_KEY = /^replaceNudge\.harnesses\.([^.]+)\.subagentStart$/;
const NOT_SUPPORTED = "not supported: its SubagentStart hook does not reach the new subagent";

const keyFor = (harness: string): string => `replaceNudge.harnesses.${harness}.subagentStart`;

/** The harnesses the nudge can be turned on for. */
const supported = (): AccountProviderAlias[] =>
    ACCOUNT_PROVIDER_ALIASES.filter((harness) => harnessHooks(harness).subagentStart !== null);

const supportedNamed = (name: string | undefined): AccountProviderAlias | undefined =>
    supported().find((harness) => harness === name);

export interface ReplaceNudgeFacts {
    /** Who ran the hook; Grok reads Claude's settings too, so the script can be started by another harness. */
    caller: string;
    settings: ReplaceNudgeConfig;
    agentType: string | undefined;
    /** The `tools:` list of the agent's definition file; null when there is no such file or it lists none. */
    agentTools: readonly string[] | null;
    server: "configured" | "absent" | "unreadable";
}

export type ReplaceNudgeVerdict = { speak: true; text: string } | { speak: false; why: string };

function silent(why: string): ReplaceNudgeVerdict {
    return { speak: false, why };
}

/** Whether a `tools:` list holds the tool the line names: an agent with Edit alone could not follow it. */
function hasReplaceTool(tools: readonly string[]): boolean {
    return tools.some(
        (tool) =>
            tool === "*" ||
            tool.includes("genesis_replace") ||
            tool === `mcp__${SERVER}` ||
            tool === `mcp__${SERVER}__*`
    );
}

export function decideReplaceNudge(facts: ReplaceNudgeFacts): ReplaceNudgeVerdict {
    const harness = supportedNamed(facts.caller);

    if (!harness) {
        return silent("its subagents would not get the line");
    }

    if (!facts.settings.harnesses[harness].subagentStart) {
        return silent("off");
    }

    if (facts.agentType && harnessHooks(harness).subagentStart?.readOnlyTypes.includes(facts.agentType)) {
        return silent("read-only agent type");
    }

    if (facts.agentTools && !hasReplaceTool(facts.agentTools)) {
        return silent("the agent's tool list has no genesis_replace");
    }

    if (facts.server !== "configured") {
        return silent(`MCP server ${facts.server}`);
    }

    return { speak: true, text: REPLACE_NUDGE_TEXT };
}

/** The `tools:` entry of an agent definition's frontmatter, inline or as a block list; null when it has none. */
export function toolsOfDefinition(markdown: string): string[] | null {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
    const lines = frontmatter?.split(/\r?\n/) ?? [];
    const at = lines.findIndex((line) => line.startsWith("tools:"));

    if (at < 0) {
        return null;
    }

    const clean = (item: string): string => item.trim().replace(/^["']|["']$/g, "");
    const inline = lines[at]?.slice("tools:".length).trim() ?? "";

    if (inline) {
        return inline
            .replace(/^\[|\]$/g, "")
            .split(",")
            .map(clean)
            .filter(Boolean);
    }

    const items: string[] = [];

    for (const line of lines.slice(at + 1)) {
        const item = /^\s*-\s+(.*)$/.exec(line)?.[1];

        if (item === undefined) {
            break;
        }

        items.push(clean(item));
    }

    return items.length > 0 ? items : null;
}

/**
 * The tool list of a custom agent, from the two folders that are cheap to look in, the project's first. A plugin
 * agent (`plugin:name`) and a file named differently from its agent are not found, so they count as able to edit.
 */
export function readAgentTools(agentType: string | undefined, cwd: string): string[] | null {
    if (!agentType || !/^[\w-][\w.-]*$/.test(agentType)) {
        return null;
    }

    const file = `${agentType}.md`;
    const path = [join(cwd, ".claude", "agents", file), nativeHomePath("claude", "agents", file)].find(existsSync);

    return path ? toolsOfDefinition(readFileSync(path, "utf8")) : null;
}

/** A JSON file as a record; a missing file is empty, one that cannot be parsed throws. */
function readRecord(path: string): Record<string, unknown> {
    return existsSync(path) ? partOf(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })) : {};
}

/** `cwd` and every folder above it, nearest first. */
function ancestors(cwd: string): string[] {
    const out = [cwd];

    for (let at = cwd; dirname(at) !== at; at = dirname(at)) {
        out.push(dirname(at));
    }

    return out;
}

function names(value: unknown): boolean {
    return Array.isArray(value) && value.includes(SERVER);
}

/**
 * Whether a session in `cwd` gets the genesis-tools MCP server: a user or project entry of `.claude.json`, or a
 * `.mcp.json`, that neither the project nor the user settings switched off. Claude Code keys a project by the folder
 * it started in, so the nearest listed folder at or above `cwd` speaks for the session. Throws on a broken file.
 * Not `ClaudeProvider`: importing mcp-manager is too slow for a hook that delays a subagent's start.
 */
export function isReplaceServerConfigured(cwd: string): boolean {
    const claude = readRecord(claudeJsonPath());
    const projects = partOf(claude.projects);
    const folders = ancestors(cwd);
    const project = partOf(projects[folders.find((folder) => projects[folder] !== undefined) ?? cwd]);

    if (names(project.disabledMcpServers)) {
        return false;
    }

    const denied = readRecord(nativeHomePath("claude", "settings.json")).deniedMcpServers;

    if (Array.isArray(denied) && denied.some((entry) => partOf(entry).serverName === SERVER)) {
        return false;
    }

    if (partOf(claude.mcpServers)[SERVER] || partOf(project.mcpServers)[SERVER]) {
        return true;
    }

    return (
        !names(project.disabledMcpjsonServers) &&
        folders.some((folder) => Boolean(partOf(readRecord(join(folder, ".mcp.json")).mcpServers)[SERVER]))
    );
}

/** The config with these harnesses on and every other one off. */
function withOn(on: readonly AccountProviderAlias[]): ReplaceNudgeConfig {
    return { harnesses: byHarness((harness) => ({ subagentStart: on.includes(harness) })) };
}

/** Whether a harness has the nudge on, so that its SubagentStart entry is worth a process. */
export function nudgesAnySubagent(config: ReplaceNudgeConfig): boolean {
    return supported().some((harness) => config.harnesses[harness].subagentStart);
}

/** The subagent edit nudge's part of `hooks.json`. Off until the user turns it on. */
export const REPLACE_NUDGE_HOOK_SECTION: HookConfigSection<ReplaceNudgeConfig> = {
    key: "replaceNudge",
    defaults: () => withOn([]),
    merge: (stored, problems) => {
        const on: AccountProviderAlias[] = [];

        for (const [name, part] of Object.entries(partOf(partOf(stored).harnesses))) {
            const harness = supportedNamed(name);
            const value = partOf(part).subagentStart;

            if (value === true && !harness) {
                problems.push(`${keyFor(name)} is ${NOT_SUPPORTED}; ignored`);
            } else if (value !== undefined && typeof value !== "boolean") {
                problems.push(`${keyFor(name)} is ${SafeJSON.stringify(value)}, not true or false; using false`);
            } else if (value === true && harness) {
                on.push(harness);
            }
        }

        return withOn(on);
    },
    settable: supported().map(keyFor),
    owns: (key) => key === "replaceNudge" || key.startsWith("replaceNudge."),
    set: (current, key, value) => {
        const name = HARNESS_KEY.exec(key)?.[1];

        if (name === undefined) {
            throw new Error(`unknown key: ${key}. Settable: ${supported().map(keyFor).join(", ")}`);
        }

        const harness = supportedNamed(name);

        if (!harness) {
            throw new Error(`${key} is ${NOT_SUPPORTED}`);
        }

        const others = supported().filter((one) => one !== harness && current.harnesses[one].subagentStart);
        return withOn(asSwitch(key, value) ? [...others, harness] : others);
    },
    entries: (config) => (nudgesAnySubagent(config) ? ["subagent-start"] : []),
    doctor: (config) =>
        ACCOUNT_PROVIDER_ALIASES.map((harness) => [
            keyFor(harness),
            supported().includes(harness) ? String(config.harnesses[harness].subagentStart) : "not supported",
        ]),
};
