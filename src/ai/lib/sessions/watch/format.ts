import { clipOneLine } from "@genesiscz/utils/string";
import pc from "picocolors";
import type { WatchDecisionView, WatchEvent, WatchEventKind, WatchSessionView } from "./types";

/** A decision as the watch shows it: the session tag first, so DECISION 1 of two sessions never reads the same. */
export function decisionRef(tag: string, decision: Pick<WatchDecisionView, "number">): string {
    return `${tag}-D${decision.number}`;
}

/** How much of a reply an event shows: all of it under the head, or one clipped line. */
export type WatchReplyMode = "full" | "line";
export const WATCH_REPLY_MODES: readonly WatchReplyMode[] = ["full", "line"];

export interface RenderOptions {
    now?: number;
    reply?: WatchReplyMode;
    /** Colors and blocks for a person at a terminal; plain text for an agent, a pipe or a Monitor. */
    color?: boolean;
}

type Colors = ReturnType<typeof pc.createColors>;

const STATE_WORDS: Record<WatchSessionView["state"], string> = {
    working: "working",
    "waiting-for-you": "waiting for you",
    question: "asks a question",
    permission: "waits for a permission",
    stalled: "stalled",
    closed: "closed during a turn",
    unknown: "state unknown",
};

const KIND_WORDS: Record<WatchEventKind, string> = {
    snapshot: "now",
    joined: "joined",
    "turn-end": "turn ended",
    question: "question",
    permission: "permission",
    stalled: "stalled",
    ended: "process ended",
    "agent-start": "sub-agent started",
    "agent-end": "sub-agent ended",
    decision: "decision",
};

function kindColor(kind: WatchEventKind, c: Colors): (text: string) => string {
    switch (kind) {
        case "turn-end":
            return (text) => c.bold(c.green(text));
        case "question":
        case "permission":
        case "decision":
            return (text) => c.bold(c.yellow(text));
        case "stalled":
            return (text) => c.bold(c.red(text));
        case "ended":
            return c.dim;
        case "agent-start":
        case "agent-end":
            return c.magenta;
        default:
            return (text) => c.bold(c.blue(text));
    }
}

function stateColor(state: WatchSessionView["state"], c: Colors): (text: string) => string {
    switch (state) {
        case "waiting-for-you":
            return c.green;
        case "question":
        case "permission":
            return c.yellow;
        case "stalled":
            return c.red;
        case "closed":
        case "unknown":
            return c.dim;
        default:
            return c.blue;
    }
}

function ago(ms: number, now: number): string {
    const minutes = Math.max(0, Math.round((now - ms) / 60_000));
    return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

function where(session: WatchSessionView): string {
    return [session.project, session.branch].filter(Boolean).join(" @ ");
}

function name(session: WatchSessionView): string {
    return session.title ?? session.sessionId.slice(0, 8);
}

function plainHead(event: WatchEvent): string {
    const place = where(event.session);
    return `[${event.tag} ${event.session.sessionId.slice(0, 8)} ${name(event.session)}${place ? ` · ${place}` : ""}]`;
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

function facts(event: WatchEvent, now: number): string[] {
    const { session } = event;
    const running = session.agents.filter((agent) => agent.status === "running").length;
    return [
        STATE_WORDS[session.state],
        `last record ${ago(session.lastAt, now)}`,
        session.live ? "process live" : "no process",
        session.host ? `host ${session.host}` : "",
        session.decisions.length > 0
            ? `open decisions ${session.decisions.map((decision) => decisionRef(event.tag, decision)).join(", ")}`
            : "",
        running > 0 ? `${running} agent${running === 1 ? "" : "s"} running` : "",
    ].filter(Boolean);
}

/** The reply (or question) an event carries, with what it is about. */
function body(event: WatchEvent): { lead: string; text: string } {
    switch (event.kind) {
        case "snapshot":
        case "joined":
            return { lead: "", text: event.session.question ?? event.session.lastText };
        case "turn-end":
        case "question":
        case "permission":
            return { lead: "", text: event.text ?? "" };
        case "stalled":
            return { lead: "no new record for 10 min while a turn runs", text: "" };
        case "ended":
            return { lead: "the process exited", text: "" };
        case "agent-start":
            return { lead: agentName(event), text: "" };
        case "agent-end":
            return { lead: `${agentName(event)}, ${event.agent?.status ?? "ended"}`, text: event.text ?? "" };
        case "decision": {
            const decision = event.decision;
            if (!decision) {
                return { lead: "", text: "" };
            }

            const recommended = decision.recommended ? ` (recommended ${decision.recommended})` : "";
            return {
                lead: `${decisionRef(event.tag, decision)} ${decision.title ?? "untitled"}${recommended}`,
                text: "",
            };
        }
    }
}

function decisionOptions(event: WatchEvent): string[] {
    return (event.decision?.options ?? []).map((option, index) => `${String.fromCharCode(97 + index)}) ${option}`);
}

function plainLine(event: WatchEvent, now: number): string {
    const { lead, text } = body(event);
    const isSessionRow = event.kind === "snapshot" || event.kind === "joined";
    const first = isSessionRow ? facts(event, now).join(", ") : lead;
    const options =
        event.kind === "decision"
            ? decisionOptions(event)
                  .map((o) => clipOneLine(o, 120))
                  .join("; ")
            : "";
    const tail = [first, options].filter(Boolean).join(". ");
    const reply = text ? clipOneLine(text, isSessionRow ? 500 : 700) : "";
    const joined = isSessionRow
        ? `${tail}${reply ? `. Last: ${reply}` : ""}`
        : [tail, reply].filter(Boolean).join(". Last: ");
    return `${plainHead(event)} ${event.kind}${joined ? `: ${joined}` : ""}`;
}

function indent(text: string, gutter: string): string[] {
    return text
        .trim()
        .split("\n")
        .map((line) => (line.trim() ? `${gutter}${line}` : gutter.trimEnd()));
}

/** A plain block: the head line, then the whole reply indented, so an agent reads it in one notification. */
function plainBlock(event: WatchEvent, now: number): string {
    const { lead, text } = body(event);
    const isSessionRow = event.kind === "snapshot" || event.kind === "joined";
    const first = isSessionRow ? facts(event, now).join(", ") : lead;
    const lines = [`${plainHead(event)} ${event.kind}${first ? `: ${first}` : ""}`];

    if (event.kind === "decision") {
        lines.push(...decisionOptions(event).map((option) => `    ${option}`));
    }

    if (text) {
        lines.push(...indent(text, "    "));
    }

    return lines.join("\n");
}

/** A colored block for a person: the tag and title, a badge for the event, the facts, then the reply under a bar. */
function colorBlock(event: WatchEvent, now: number, reply: WatchReplyMode): string {
    const c = pc.createColors(true);
    const { session } = event;
    const place = where(session);
    const head = [
        c.bold(c.cyan(event.tag)),
        c.bold(name(session)),
        place ? c.dim(place) : "",
        c.dim(session.sessionId.slice(0, 8)),
    ]
        .filter(Boolean)
        .join("  ");
    const isSessionRow = event.kind === "snapshot" || event.kind === "joined";
    const { lead, text } = body(event);
    const badge = kindColor(event.kind, c)(`● ${KIND_WORDS[event.kind]}`);
    const detail = isSessionRow
        ? [
              stateColor(session.state, c)(STATE_WORDS[session.state]),
              ...facts(event, now)
                  .slice(1)
                  .map((f) => c.dim(f)),
          ]
        : [lead ? c.white(lead) : ""];
    const lines = [head, `  ${[badge, ...detail.filter(Boolean)].join(c.dim(" · "))}`];

    if (event.kind === "decision") {
        lines.push(...decisionOptions(event).map((option) => `  ${c.yellow(option.slice(0, 2))}${option.slice(2)}`));
    }

    if (text) {
        const shown = reply === "full" ? text : clipOneLine(text, 300);
        lines.push(...indent(shown, `  ${c.dim("│")} `));
    }

    return `${lines.join("\n")}\n`;
}

/** One event for a reader: a colored block for a person, else plain text (one line, or a block with the whole reply). */
export function renderEvent(
    event: WatchEvent,
    { now = Date.now(), reply = "full", color = false }: RenderOptions = {}
): string {
    if (color) {
        return colorBlock(event, now, reply);
    }

    return reply === "full" ? plainBlock(event, now) : plainLine(event, now);
}

/** One event as one line: the Monitor tool turns each stdout line into a notification row. */
export function eventLine(event: WatchEvent, now = Date.now()): string {
    return plainLine(event, now);
}
