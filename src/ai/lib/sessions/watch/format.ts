import { clipOneLine } from "@genesiscz/utils/string";
import type { WatchDecisionView, WatchEvent, WatchSessionView } from "./types";

/** A decision as the watch shows it: the session tag first, so DECISION 1 of two sessions never reads the same. */
export function decisionRef(tag: string, decision: Pick<WatchDecisionView, "number">): string {
    return `${tag}-D${decision.number}`;
}

const STATE_WORDS: Record<WatchSessionView["state"], string> = {
    working: "working",
    "waiting-for-you": "waiting for you",
    question: "asks a question",
    permission: "waits for a permission",
    stalled: "stalled",
    closed: "closed during a turn",
    unknown: "state unknown",
};

function ago(ms: number, now: number): string {
    const minutes = Math.max(0, Math.round((now - ms) / 60_000));
    return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

function head(event: WatchEvent): string {
    const { session } = event;
    const name = session.title ?? session.sessionId.slice(0, 8);
    const where = [session.project, session.branch].filter(Boolean).join(" @ ");
    return `[${event.tag} ${session.sessionId.slice(0, 8)} ${name}${where ? ` · ${where}` : ""}]`;
}

function summary(event: WatchEvent, now: number): string {
    const { session } = event;
    const running = session.agents.filter((agent) => agent.status === "running").length;
    const parts = [
        STATE_WORDS[session.state],
        `last record ${ago(session.lastAt, now)}`,
        session.live ? "process live" : "no process",
        session.host ? `host ${session.host}` : "",
        session.decisions.length > 0
            ? `open decisions ${session.decisions.map((decision) => decisionRef(event.tag, decision)).join(", ")}`
            : "",
        running > 0 ? `${running} agent${running === 1 ? "" : "s"} running` : "",
    ].filter(Boolean);
    const reply = session.question ?? session.lastText;
    return `${parts.join(", ")}${reply ? `. Last: ${clipOneLine(reply, 500)}` : ""}`;
}

function agentName(event: WatchEvent): string {
    const agent = event.agent;
    if (!agent) {
        return "";
    }

    const label = agent.name ?? agent.description ?? agent.id.slice(0, 8);
    const kind = [agent.agentType, agent.model].filter(Boolean).join(", ");
    return kind ? `${label} (${kind})` : label;
}

/** One event as one line: the Monitor tool turns each stdout line into a notification row. */
export function eventLine(event: WatchEvent, now = Date.now()): string {
    const text = event.text ? clipOneLine(event.text, 700) : "";

    switch (event.kind) {
        case "snapshot":
        case "joined":
            return `${head(event)} ${event.kind}: ${summary(event, now)}`;
        case "turn-end":
            return `${head(event)} turn-end: ${text}`;
        case "question":
        case "permission":
            return `${head(event)} ${event.kind}: ${text}`;
        case "stalled":
            return `${head(event)} stalled: no new record for 10 min while a turn runs`;
        case "ended":
            return `${head(event)} ended: the process exited`;
        case "agent-start":
            return `${head(event)} agent-start: ${agentName(event)}`;
        case "agent-end":
            return `${head(event)} agent-end (${event.agent?.status}): ${agentName(event)}${text ? `. Last: ${text}` : ""}`;
        case "decision": {
            const decision = event.decision;
            if (!decision) {
                return `${head(event)} decision`;
            }

            const options = decision.options
                .map((option, index) => `${String.fromCharCode(97 + index)}) ${clipOneLine(option, 120)}`)
                .join("; ");
            const recommended = decision.recommended ? ` (recommended ${decision.recommended})` : "";
            return `${head(event)} decision ${decisionRef(event.tag, decision)}: ${decision.title ?? "untitled"}${recommended}. ${options}`;
        }
    }
}
