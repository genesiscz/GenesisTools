---
status: Accepted
date: 2026-12-17
---

# The tracker connector calls one door, and an MCP server or the tracker's HTTP API opens it

The tracker connector reached its tracker only through an MCP server of the registry: the gateway of mcp-manager holds
the login, so the connector kept no credential. The cost is that a sync needs mcp-manager, its gateway and an enabled
server, and a machine without them (a server that hosts the work store) cannot sync at all. The owner asked on
2026-12-17 03:12 "why does it need mcp for?", and for a client of the tracker's own API beside it, with the MCP way
still possible.

The connector's passes call one door (`TrackerCall`, `src/work/connectors/tracker/door.ts`): a tool, its arguments and
what the call is for, answered as the tool's JSON. A way to the tracker implements `TrackerTransport` (its settings, a
line for `status`, and `open` for one pass). There are two, in one table (`WAYS`): `mcp` (`mcp.ts`, the tool calls as
before) and `api` (`vitrinka-api.ts`, `VitrinkaApiClient extends ApiClient`, one request of `/api/v1` for each call).
The tracker's MCP server serves the same HTTP handlers inside its own process, so the JSON of a request equals the
JSON of the tool, and the code that reads an answer is shared. Each way has its own key in the connector's settings
(`mcp: { server }`, `api: { baseUrl, token }`), and `transport` names the one in use. A section written before
(`server`) reads as `mcp.server`, so no file changes and the MCP way stays the default.

The token of the API way is a `SecureRef` into the vault (`work/connectors/<connector>/<host>`, each character of the host
that a vault path cannot hold written as `_` and two hex digits), read with a purpose
line when a pass opens the door. `tools work connector api` saves it from standard input or a hidden prompt. It is not
a method of the table, because a method's parameters reach the day log, the failures log and an agent's transcript.
The browser's store was ruled out by the owner in the same message, and a sync pass runs with no browser.

Main disadvantage: two ways must stay equal. A call that the connector adds needs a row in `API_CALLS`, and only a
test against a fake server proves the API way, because a pass against the real tracker writes there. The API way is
also the first connector code written for one product (its routes and its workspace header).

Found on the way: an update sent a removed parent as `parentId: null`. By the tracker's source, its update reads a
missing parent as "leave it", and its MCP tool takes a number or a string there and drops a null argument. So a
parent removed here stayed outside. Both ways now send 0 (`updateArgs`), which the tracker documents as "detaches".

Rejected: a typed port with one method per operation (a larger rewrite of the pass that every live pairing depends
on, for the same two implementations); a second connector for the API (the three-way compare, the type mapping and
the link sync would exist twice); the token read from the tracker's own CLI on each pass (a process start per pass,
and that CLI as a dependency of a server); the token in work.db or in the machine file (a backup, an export of the
settings or a `cat` would show it).
