/** A `Reply` as an MCP tool answer: the text form for the model, the whole reply as the structured result. */
import type { ToolAnswer } from "@genesiscz/utils/mcp/tool-entry";
import { type Door, type Formatter, render } from "./formatter";
import type { Reply } from "./reply";

/**
 * noteOf: the warning that the structured half needs. A client can hand the model that half alone, so what the text form
 * warns of stands there too, and so does a warning about words that only the data holds.
 */
export function replyToToolAnswer<T>(
    reply: Reply<T>,
    formatter: Formatter<T>,
    door: Door,
    noteOf?: (text: string, reply: Reply<T>) => string | null
): ToolAnswer {
    const { stdout, stderr } = render(reply, formatter, "text", { tty: false, width: 120, door });
    const text = [stdout, ...stderr].filter((part) => part.length > 0).join("\n");
    const note = noteOf?.(text, reply) ?? null;
    return {
        text: text.length > 0 ? text : reply.ok ? "ok" : "failed",
        structuredContent: { ...reply, ...(note !== null ? { note } : {}) },
        ...(!reply.ok ? { isError: true } : {}),
    };
}
