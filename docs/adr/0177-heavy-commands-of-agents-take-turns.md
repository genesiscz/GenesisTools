---
status: Accepted
date: 2026-12-31 22:27
---

# Heavy commands of agents take turns behind a shim on PATH, nobody waits for cores, and every fault runs the command

Up to thirty agent sessions work on one Mac beside its user. Each starts builds and tests as if it were alone: a test
suite takes one worker for each core, and three suites take three times all cores. The rules for power (`power` in the
config) decide whether a job runs at all, not how many share the Mac. This record is about where a job is caught, what it
may be made to wait for, and what the pool may never do.

## Decision

1. **The door is a `sh` file with the name of the program, first on PATH, in shells of agents only.** After the turn it
   becomes the program (`exec`), so exit code, signals, input and terminal stay the program's own. A person's shell never
   has the folder on PATH.
2. **Nobody waits for cores.** A job gets the workers that are free, and at least 2. It waits only for a key, the lock that
   its tool takes anyway: one Swift build in one scratch folder, one app build or test in one checkout (ADR 0190).
3. **A build steps back by the class of macOS, not by a number.** `utility` for work without a time limit of its own,
   `normal` for tests, which have one. `nice` had no effect in three probes.
4. **A turn is one file, and its owner is the process with its start time.** A killed job holds nothing, a second process
   with the same number is not the owner, and no server has to live.
5. **One table of kinds** (`POOL_KINDS`). The shims are generated from it, and a kind in the config is a change of a row or
   a new row.
6. **Every fault runs the command as before**: a front that crashes, a config that does not parse, a lock that stays taken.
   The file `~/.genesis-tools/pool/off` ends the pool without any program.
7. **Three states, in order: off, yield, on.** `yield` has the class and the keys, `on` also the number of workers. It ships
   off, and only a person at a terminal installs it or switches it on.
8. **It is measured before it is switched on.** One look each minute records how long a small loop takes and how many cores
   each job of an agent uses, also while the pool is off, so each state is compared with the days before it.

Main disadvantage: a shim is a second place that can break a command, and it does not see a program that is started by its
full path, a container, or Gradle.

## Considered

- **A hook of the harness that rewrites the command line.** Rejected: it sees the text and not the program. A package
  script, a `cd … && …` and a script file hide what runs, and each harness has hooks of its own.
- **A queue with a daemon.** Rejected: the daemon would be one more thing without which nothing builds.
- **A limit on cores that makes jobs wait.** Rejected: an agent that waits for minutes starts the command again, or ends its
  turn. A slower job ends, a waiting one is asked about.
- **`tools pool run <command>`, which agents are told to use.** Rejected: a rule in a text is followed until the next
  compaction.
- **A stop signal to a job when the user comes back.** Rejected: a test that is stopped fails by its own clock, and a tool
  that holds a lock holds it while it sleeps.
