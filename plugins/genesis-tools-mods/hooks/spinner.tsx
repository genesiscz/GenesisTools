// Live progress on the spinner line: while the main loop waits on a tool, the line names the tool, what it runs and
// for how long, and how many subagents are working (`Sauteing… · Bash bun run test 2m 10s · 2 agents`); a code-mode
// script's call names its script first (`script "Read env" · 5 calls · Read src/a.ts 3s`). A timer
// draws the line again every 2 s while anything runs. `mods.spinner.enabled` switches it.
import { spinnerScriptLabel } from "./codemode";
import { type Feature, type Host, isRecord, settingsOf, shortDuration } from "./shared";

const running = new Map<string, { label: string; at: number; id: string }>();
let agents = 0;
const BUSY = new Set(["pending", "running", "waiting"]);
/** The main loop's Poll calls that run now (code mode's own tool), by id, with their start time. */
const polls = new Map<string, number>();

export function toolLabel(tool: string, input: unknown): string {
    const held = isRecord(input) ? input : {};
    const what = [held.description, held.command, held.file_path, held.pattern, held.url].find(
        (value): value is string => typeof value === "string" && value.trim() !== ""
    );
    const short = what ? what.replace(/\s+/g, " ").trim() : "";

    return short ? `${tool} ${short.length > 40 ? `${short.slice(0, 40)}…` : short}` : tool;
}

/** The suffix after the spinner word: the engine's own, then the longest running tool and the busy agents. */
export function progressSuffix(base: string, now: number): string {
    const parts: string[] = [];
    const poll = [...polls.values()].sort((a, b) => a - b)[0];

    // A Poll waits for scripts and agents to end. It leads the line, so the wait never reads as a wait on another tool.
    if (poll !== undefined) {
        parts.push(`Poll: waiting ${shortDuration(now - poll)}`);
    }

    const oldest = [...running.values()].sort((a, b) => a.at - b.at)[0];

    if (oldest) {
        const more = running.size > 1 ? ` +${running.size - 1}` : "";
        // A code-mode script's call names its script first (`mods.codemode.spinner`), with its calls so far.
        const script = spinnerScriptLabel(oldest.id);
        parts.push(`${script ? `${script} · ` : ""}${oldest.label} ${shortDuration(now - oldest.at)}${more}`);
    }

    if (agents > 0) {
        parts.push(`${agents} agent${agents === 1 ? "" : "s"}`);
    }

    return parts.length ? `${base} · ${parts.join(" · ")}` : base;
}

/**
 * Notes a Poll of the main loop for the spinner line and returns its end; a subagent's Poll is not noted. Claude Code
 * gives code mode's own tools only to a `tool.call` hook whose matcher spells the name, so register.tsx calls this
 * from a `{ tool: "Poll" }` hook.
 */
export function notePoll({
    id,
    agentId,
    at = Date.now(),
}: {
    id: string;
    agentId?: string;
    at?: number;
}): (() => void) | undefined {
    if (agentId !== undefined) {
        return undefined;
    }

    polls.set(id, at);

    return () => {
        polls.delete(id);
    };
}

async function beat(host: Host): Promise<void> {
    if (!(await settingsOf(host)).spinner.enabled) {
        return;
    }

    const list = await host.agents().catch(() => []);
    agents = list.filter((agent) => BUSY.has(agent.status)).length;

    if (running.size > 0 || agents > 0 || polls.size > 0) {
        host.redraw("spinner");
    }
}

export const spinner: Feature = {
    async start(host) {
        host.every(2_000, () => {
            void beat(host);
        });
    },
    beforeTool(_host, e) {
        if (e.agentId !== undefined) {
            return undefined;
        }

        const id = e.tool_use_id;
        running.set(id, { label: toolLabel(e.tool, e), at: Date.now(), id });

        return () => {
            running.delete(id);
        };
    },
};
