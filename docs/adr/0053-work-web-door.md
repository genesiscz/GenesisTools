---
status: Accepted
date: 2026-12-07
---

# Serve the work dashboard's reads and writes from the dashboard's own server, with no daemon

The owner asked on 2026-12-07 for a web side of `tools work`: a project manager with a tree, a list, a board, a
timeline and an item detail on the work store. The store is one SQLite file that every process opens by itself, and
the CLI, the MCP tools, the node REPL and the app service all derive from one method table
(`src/utils/work/api.ts`). The web needed a door to that table and a way to see a change that another process made.

The door is `createWorkHttpHandler` (`src/work/lib/server/http.ts`), mounted as one server route of the dashboard
(`/api/work/$`), so the dashboard is one process on one port (3078, bound to 127.0.0.1). `POST
/api/work/call/:method` checks the params against the method's own schema and calls `callWorkHere` with
`atSurface: { project, surface: "web" }`: every call, a read too, acts as the owner at the web surface and never
takes the identity of the session that started the server. A write needs the dashboard's own `Origin` and the header
`x-work-surface: web`. No behaviour lives in a route: what the web can do, the CLI can do. `GET /api/work/events` is
a server-sent stream from one feed per process (`subscribeWorkChanges`, `src/utils/work/store/feed.ts`): a read of the journal head each second on one open connection. The feed does not watch the store's folder
(changed 2026-12-07): the folder watch opens and closes `work.db-shm` inside the process, the close drops the SQLite
locks of the process, and the next opener truncates the wal-index under it, so the dashboard died with a bus error. Each change names the request ids of its writes, so a tab drops the report of a
write it made itself. The root route renders in the browser only: every view reads its data there and the settings
live in localStorage, so a page the server drew from the default settings never matched the browser's first render.

Main disadvantage: a local process that forges the `Origin` header can write as the owner with no session on
record. The same process can already write the database file, so the door adds no new reach, but the journal then
names the web surface for a write no person made.

Rejected: a daemon or a second server process for the store (the store needs no scheduler, and a second port needs
a second lifecycle); a watch on the WAL file per connection (the file goes away at a checkpoint, and a later watch
stays deaf); routes with rules of their own (a second place where a write can be allowed or refused).
