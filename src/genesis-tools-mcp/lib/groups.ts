import type { ToolGroupRow } from "@genesiscz/utils/mcp/tool-group";

/**
 * The tool groups this server mounts beside its own tools, one row each. A new group is one row here plus the group
 * module's `toolGroup()`; the capability matcher, the lazy load, the registry cache key and the close come from the
 * row. Each `load` imports its tool only when a capability list can expose the group.
 */
export const TOOL_GROUPS: readonly ToolGroupRow[] = [
    {
        // The evaluation stack (about 80 MB resident, measured 2026-10-01).
        id: "jev",
        prefix: "jev_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/jev/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // The native runner and the plan and workflow runners.
        id: "control",
        prefix: "control_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/control/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // The HTML converter; a curl worker starts on the first chrome request.
        id: "fetch",
        prefix: "fetch_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/fetch/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // An unofficial Alza.cz client with sign-in, basket and orders: most hosts have no use for a shop's 40 tools.
        id: "alza",
        prefix: "alza_",
        optIn: true,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/alza/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // Live Waze reports read through a live-map tab in the user's Brave over CDP: it drives the user's real browser.
        id: "waze",
        prefix: "waze_",
        optIn: true,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/waze/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // The limits store, the forecast and the rankers.
        id: "usage",
        prefix: "usage_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/ai/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // Clips of streams: only an agent that edits videos needs them, and a picture is a path here, so the REPL
        // toolset `clips` is the better door for one that can look.
        id: "clips",
        prefix: "clips_",
        optIn: true,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/clips/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // Reads X posts from their links. On by default: an agent meets such a link in any kind of work, and a public
        // post needs no account and no browser.
        id: "x",
        prefix: "x_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/x/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // Contact sheets of a video file. On by default beside `x`, whose answers name these tools as the next step.
        id: "video",
        prefix: "video_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/video/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // The work store (handoffs, tasks, spotted items). On by default since the store became the truth for handoffs
        // (work-items P6, decision 17 a); that landing cost every running session one prompt-cache miss.
        id: "work",
        prefix: "work_",
        optIn: false,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/work/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
    {
        // The owner's notes and one question to everything. Opt-in: a new group changes the tool list of every session,
        // and what it answers goes to the model that asks.
        id: "brain",
        prefix: "brain_",
        optIn: true,
        // lint-rules-ignore: the MCP server loads a tool group only when a capability list exposes it
        load: () => import("@app/brain/mcp/genesis-tools").then((m) => m.toolGroup()),
    },
];
