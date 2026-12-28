---
status: Accepted
date: 2026-12-28 06:12
---

# The work dashboard serves a build and swaps its worker when the code changes

`tools work dashboard up` ran Vite's dev server for days, in a checkout that agents edit all day. The owner stopped it at
2 to 4 GB of memory. ADR 0053 put the store's door into that same process.

## Evidence

Measured on 2026-12-28 on a copy of the live store (3,500 items), `footprint` of the process:

- 30 edits of one server file (`src/utils/work/handlers.ts`) took the dev server from 754 MB to 3,092 MB. After each edit
  it loads the work library again, and the old copies stay until a collection that came only at about 3.2 GB.
- One load of the overview left it at 770 to 930 MB.
- The same page and the same door in a plain `Bun.serve` process: 140 MB after the same load, 60 MB for its supervisor.
- A build of the page takes 3 to 5 s in a child process.

## Decision

1. **`up` serves a build.** `vite build --mode loopback` writes the page, and a worker (`src/work/lib/server/dashboard/`)
   answers the port with the files and with `createWorkHttpHandler`. No process that stays loads Vite.
2. **It follows commits, not edits.** While somebody uses the dashboard, it compares git's tree hashes at most every 30 s.
   A commit that changed the page builds it; a commit that changed any code the worker loaded starts a new worker. The new
   worker loads first, then takes the port. Code that does not build or load leaves the old worker in place.
3. **A tab says when it is old.** The event stream names the build, and the connection mark offers a reload. It never
   reloads by itself, because a person may be typing.
4. **A worker over 1 GB is replaced**, with a warning in the log, so another leak cannot fill the memory.
5. **`tools work dashboard dev`** is the dev server with hot reload, for work on the page.

Main disadvantage: an edit that is not committed no longer shows in the running dashboard. A restart builds what is on the
disk.

## Considered

- **Keep the dev server and force a collection after each edit.** Rejected: 750 MB at rest, a file watcher over the whole
  source tree, and a half-finished edit of an agent still breaks the open page.
- **`vite preview` behind a proxy, as the dev-dashboard does.** Rejected: 287 MB, and the door needs no Vite.
