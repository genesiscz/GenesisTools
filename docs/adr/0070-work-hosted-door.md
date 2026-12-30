---
status: Accepted
date: 2026-12-17
---

# A hosted work store is the local door behind an entry, and one table says what each method needs

`tools work` was one SQLite file on one Mac. Five doors (the CLI, the MCP tools, the node REPL, the app and the web
dashboard) call one method table in their own process. The owner asked on 2026-12-17 for a store that can run on a
host, a web client that is a build of its own, people who join, settings for each person, and the tracker token set
from the web, while a Mac with no server works as today.

The server is the same door, not a second API. `tools work serve` (`src/work/lib/server/serve.ts`) runs one Bun
process: `createWorkHttpHandler({ entry, door, feed })` with the people entry, on the server host, beside the files of
the client build. The loopback dashboard runs the same handler with `loopbackEntry` (the Host, Origin and surface
checks of before), so a route cannot hold a behaviour that the CLI lacks.

Three values are resolved one time each, at one boundary:

- The caller (`Caller` in `src/utils/work/door.ts`): this process, the owner at a surface of this Mac, or a person.
  A person caller needs an `AdmittedPerson`, a value only the people store makes after it checked a device token
  against a live row, so no code can name a person by a plain object. `actorOf(caller)`
  (`src/work/adapters/actor.ts`) is the only place an `Actor` is built.
- The host (`StoreHost`, `src/work/hosts/`): what the machine that runs the store has. The Mac host is the wiring of
  before. The server host has people and, with a vault key, the vault; it has no old handoff log, no session
  delivery, no triggers, no repository rules and no Reminders. `hostHere()` reads data: a home with
  `work/server/config.json` is a server host for every door, so the CLI on the host loads no Mac port.
- The needs of a method (`METHOD_NEEDS`, `src/utils/work/hosting/needs.ts`): one row for each method, so a method
  without a row does not compile. The row names the access level (reader, member, admin), whether only a human may
  call it, and the capabilities it needs. The gate (`refusalOf`), the method `about` and the client's hidden controls
  (`useCan`) read the same row. With no host in the session (every caller of before) the gate refuses nothing.

The client and the server talk through one list of addresses with their schemas (`WORK_ROUTES`,
`src/utils/work/remote/routes.ts`) and one fetch client (`workServerClient`), which the web client and a remote door
of a Mac share. The web client is a static build (`tools work client build`); `work-client.json` beside its
`index.html` names its server, and with no file the page's origin is the server.

A secret never travels as a method parameter. A secret enters through `deposit(slot, secret)` of the door (on the
wire `PUT /api/work/secret/<kind>` with the secret as the text body), and lands in the vault of the machine that runs
the store. `SLOT_NEEDS` gates it like a method. A connector says what it needs from a host (`Connector.needs`, and
the needs of each of its ways), and `connectorsFor(has)` gives the table a host can run.

A hosted store keeps handoffs, their claims, ticks, comments and members in the store itself (a handoff made there has
the `h_` prefix, and its members are slots `t1`, `t2` and so on), because a server has no old handoff log.

Main disadvantage: every new method must add a row to `METHOD_NEEDS` and decide who may call it on a server. That
is the point of the table, but it is one more place to touch.

Added 2026-12-29 19:32: the routed door of a Mac is built. The owner chose one program with two modes and one remote
door. `callWorkDoor` (`src/work/doors/`) is the one call of every surface of a machine: `stores.json` names the joined
servers and the project of each, a bound project goes through `remoteDoor` with the device token from the vault, and a
name the file does not hold is refused, never written locally. With no file, a call without `--store` is local and reads
no vault; `--store <name>` other than `local` is refused (`STORE_UNKNOWN`). Each join keeps its device token at a
vault path of its own, so the address and the token pointer that one call reads stay a pair: a call that waited across
a leave and a new join of the name finds no token. A call that names projects of different
stores is refused (`STORE_MIXED`). The
lint rule `no-local-work-door` keeps a new surface from calling the local door past the route. The trigger daemon and
the loopback dashboard stay on the local store. A secret deposit says who sends it in the header `x-work-caller`, so the
server refuses a deposit that says it comes from an agent. A request with no header, or with false claims, is not
refused: as with the claims of a call, this is what the sending machine says, and the device token is what proves the
person.

Rejected: a networked SQLite (a database connection has no person, and the rules would run on each caller's Mac); a
separate server with a resource API (every method would exist twice); every door as an HTTP client, also on a Mac
(local mode would gain a daemon, a port and a start race); the dashboard behind an auth proxy (client and server stay
one build, and agents need a second way in); the person as a call option with a shared token (a caller could name any
person); an actor kind "person" (every switch on the kind and the Swift mirrors would change in local mode).
