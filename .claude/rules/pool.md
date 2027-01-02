---
paths:
  - "src/pool/**"
  - "src/utils/pool/**"
  - "src/utils/process/program-on-path.ts"
---

# tools pool

The decisions and what was rejected: `docs/adr/0177-heavy-commands-of-agents-take-turns.md`, and
`docs/adr/0189-single-sessions-try-the-pool-on-the-owners-words.md`. Use: `src/pool/README.md`.

- `src/utils/pool/` is the rule, the table and the tickets, `src/pool/` the shims, the commands and the minute look.
- **A new kind of job is one row in `POOL_KINDS`** (`kinds.ts`) and one line in `__fixtures__/command-lines.ts`. The shims
  are generated from the row, and both tests read the fixture: the table and the `sh` must see the same kind.
  A row names the program that works (`node *bin/jest`), never a package script, because what the script starts meets
  the door by itself.
- **`front.ts` imports the modules, never the index of `src/utils/pool`.** Every heavy command starts it, and the index
  loads each agent's transcript reader (80 ms against 50 ms for one command). It has no `node_modules` beside it, so `buildFront` puts
  `front-logger.ts` in the place of the shared logger, and the shim starts it with `--no-install`.
- **Every fault ends at the real program.** Nothing in the shim or the front may stop a command, change its exit code or
  write on its stdout. A line for the agent goes to stderr.
- **Nobody waits for cores**, only for a key. A key is a lock that the tool takes by itself.
- **`withTurn` first, the lock second** (`withAppBuildSlot`). The other order would hold the lock while it waits.
- **A key of a folder names one tree.** The shim's front (`folderOf`) and the code's `withTurn` must name the same folder
  for a command, or a build and a test of one checkout get two turns.
- **Code that saves the path of a program for later uses `bunProgram()` or `programOnPath()`**, never `Bun.which` or
  `process.execPath`: inside an agent's shell the first gives a shim, inside `tools` the second gives a copy of bun.
- A test never runs `installPool` without a home of its own, and passes the folder of its stand-in programs.
- An agent never switches the pool on: `install`, `yield` and `on` refuse without a person. It may start a trial
  (`tools pool trial start`) with the owner's words: two sessions, 48 hours. Do not widen these numbers.
- **Ask `isSwitchedOff(session)` and `stateFor(session, config)`, never the config alone:** a session can have a trial.
- **The end of a job comes from its watcher** (`lib/watch-end.ts`, `<ticket>.end`). `withTurn` measures its own work; the
  work calls `begin` when it has its own lock, or the wait counts as work.
- **The metrics service answers 10,000 events at most and does not say that it cut.** Read a span with `everyEvent`.
