/**
 * The way to the tracker through an MCP server of the registry: the tools `create`, `get`, `list`, `update`,
 * `delete` and `label_task`. The gateway of mcp-manager holds the login, so this way keeps no credential.
 */
// lint-rules-ignore: the MCP kit lives in the scripts tool; a connector is tool code that calls an MCP server
import { data, isError, type Kit, text, withKit } from "@app/scripts/lib/kit";
import { z } from "zod";
import { type PacingOptions, paced, type TrackerCall, type TrackerTransport } from "./door";

export const mcpSettings = z.object({
    /** The MCP server's name in the registry. */
    server: z.string().min(1),
});

export type McpSettings = z.infer<typeof mcpSettings>;

/** The answer of a tool: its JSON, or an error with the server's own text. */
function answer(raw: unknown, what: string): Record<string, unknown> {
    if (isError(raw)) {
        throw new Error(`${what}: ${text(raw).slice(0, 300)}`);
    }

    const parsed = data<Record<string, unknown>>(raw);

    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${what}: no JSON in the answer (${text(raw).slice(0, 200)})`);
    }

    return parsed;
}

/** A tool call of an MCP server with the pacing of `paced`; an `isError` answer that names a rate limit is retried. */
export function pacedCall(call: Kit["call"], options: PacingOptions = {}): Kit["call"] {
    return paced(call, options, (raw) => (isError(raw) ? text(raw) : undefined));
}

/** The door of one MCP server: each call is a tool call of it, and the answer is the tool's JSON. */
export function mcpDoor(call: Kit["call"], server: string): TrackerCall {
    return async (tool, args, what) => answer(await call(server, tool, args), what);
}

/** The MCP way over a given kit opener; the connector uses `withKit`, a test passes a fake one. */
export function mcpTransportWith(open: typeof withKit): TrackerTransport<McpSettings> {
    return {
        settings: mcpSettings,
        describe: ({ server }) => `the MCP server ${server}`,
        // A read-only open (the connector's check) writes no registry cache and mints no gateway token; a pass does. It
        // also marks its gateway calls as a diagnostic, so the gateway never refreshes (and so spends) a stored login.
        open: ({ server }, { pacing, timeoutMs, readOnly = false }, pass) =>
            open((kit) => pass(mcpDoor(pacedCall(kit.call.bind(kit), pacing), server)), {
                servers: [server],
                timeoutMs,
                persist: !readOnly,
                diagnostic: readOnly,
            }),
    };
}

export const mcpTransport: TrackerTransport<McpSettings> = mcpTransportWith(withKit);
