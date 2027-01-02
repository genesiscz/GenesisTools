# tools pool

Lets the heavy commands of coding agents share one Mac with the person who uses it. Builds step back behind your
programs, two jobs never fight for one lock, and tests get as many workers as are free now. Your own terminal never
meets it. macOS only, and off until you switch it on.

## Quick start

```bash
tools pool                  # who runs, who waits, and which mode the Mac is in
tools pool sampler on       # measure how the Mac feels, one look each minute, also while the pool is off
tools pool install          # write the shims, and the block that puts them on the PATH of agents
tools pool yield            # switch on the first step: builds step back, one key goes to one job
tools pool doctor           # check the shims, the front and the shells of each agent
tools pool away-after 1     # minutes without a key or the pointer after which the jobs get all cores
tools pool off              # end it: every command runs as without the pool

tools pool times            # which builds, tests and checks take long
```

`install`, `uninstall`, `yield`, `on`, `off`, `away`, `away-after` and `auto` need you at a terminal: an agent cannot run them. When
no tool works any more, `touch ~/.genesis-tools/pool/off` ends the pool too, and removing the folder
`~/.genesis-tools/pool/trial` ends every trial.

## Commands

Show:

- `tools pool [--json]`: the state, the mode with its reason, the running and the waiting jobs.
- `tools pool missed [--json]`: programs of agents that kept over 2 cores busy for over 20 seconds without a turn. A row
  is missing for them, or a shim did not see them.
- `tools pool times [--since 7d] [--by command|part|project|kind] [--sort together|longest|half|runs] [--project <name>]
  [--limit <n>] [--json]`: how often each command ran, how often it failed, and how long it took. It knows each test run,
  type check and hook of GenesisTools, each app build, and every heavy command that had a turn. `part` is the folder in
  the repository, such as one app.
- `tools pool look [--json]`: one look now, about 3 seconds: how long a small loop and a timer take, and the busy cores
  of each agent job.

Steer:

- `tools pool off | yield | on`: the state. See "How it works".
- `tools pool quiet [time]`: the small numbers of the mode `low` for all sessions, for 2 hours or the time you name.
  An agent may run this one.
- `tools pool away [time]`: the big numbers, also while somebody uses the Mac.
- `tools pool away-after [minutes]`: shows or sets the minutes without a key or the pointer after which the mode `away`
  comes by itself. 1 when you set nothing.
- `tools pool auto`: ends a choice by hand. An agent never ends a choice of yours.
- `tools pool skip --why "<the user's order>" -- <command>`: one run that shares with nobody, for a measurement. It gets
  all cores and the normal class and is never stepped back. While it runs, builds of others step back and a new test
  suite gets 2 workers. `tools pool missed` lists these runs with their reason.

Try it with single sessions, while it is off for all others:

- `tools pool trial`: who has a trial, until when, and on whose words.
- `tools pool trial start <session…> [--for 12h] [--state on|yield]`: writes the shims and no shell file. An agent needs
  your exact words, `--quote "…" --said-in <session>`, which are looked up in the messages that you wrote there in the last
  48 hours. It may give a trial to two sessions, for 48 hours at most. The commands of the session meet the pool when
  `~/.genesis-tools/pool/bin` stands first on their PATH.
- `tools pool trial end`: ends every trial now.

Set up:

- `tools pool install`: builds the front, runs each new shim in a scratch folder, and writes the shims and the shell
  files only when all of them passed. The state does not change.
- `tools pool uninstall`: takes the block out of the shell files. The shims stay as small files that only find the real
  program, because a service may have saved such a path.
- `tools pool doctor [--json]`: changes nothing. Exit code 1 when something is wrong.
- `tools pool sampler [on|off]`: the daemon task `pool-look`, one look each minute.

## How it works

**The door.** `install` writes a small `sh` file for `bun`, `ffmpeg`, `node`, `php`, `swift` and `xcodebuild` into
`~/.genesis-tools/pool/bin`, and a block into `.zshenv`, `.zprofile`, `.zshrc`, `.bash_profile`, `.bash_login`,
`.profile` and `.bashrc` (only the files that exist; `.zshenv` is made). The block puts that folder first on PATH when the shell belongs to an agent. The
shim looks at the command line. A light command starts at once. A heavy one asks the front for its turn, and then the
shim becomes the command: exit code, signals, input and terminal are the command's own.

**The turn.** Each job writes one file into `~/.genesis-tools/pool/tickets`. Its owner is the process itself, with its
start time, so a killed job holds nothing.

- Nobody waits for cores. Beside a full Mac a job gets 2 workers and starts now.
- A job waits only for a key, the lock that its tool takes anyway: one Swift build in one scratch folder, one build or
  test of the app in one checkout. It says after 2 seconds whom it waits for, and starts by itself. App tests and builds
  of different checkouts run side by side; only the swap of the installed app is one at a time.
- What a job starts needs no turn of its own. A server or a watcher runs outside the pool, with all that it starts.

**Agents that run already.** A command that runs now keeps its PATH and its workers. The next one is reached like this:

- Claude Code takes the PATH of a command from a snapshot of its own start, so the shell files alone do not reach it.
  A new, resumed or compacted session gets the folder from the start hook of `tools agents hooks` (`CLAUDE_ENV_FILE`).
  A session that runs already gets it with its next command: the hook before a command puts one line in front of it.
  Only in a session that asks for no permission, because Claude Code checks its permission rules against the changed
  command. Other sessions get it with their next start or compaction.
- Codex starts a login shell for each command, so the shell files reach its next command.
- Grok was not tried.

**A build that runs while you come back** started in the normal class, and its class cannot change. macOS can hold a
running process in the background class and let it go again, so the pool does that within about 5 seconds, and ends it
when you leave, when you switch the pool off, or when the build ends. Tests are never held: they have time limits, and
on a full Mac a held process gets about 8% of the time of a normal one. What a held build started meanwhile keeps the
class until it ends.

**The state.**

- `off`: nothing happens. This is the default.
- `yield`: builds and video work run in the macOS class `utility` (`taskpolicy -c utility`), so your programs come first,
  and the keys work. In the mode `away` they run as always: nobody is there for whom they would step back.
- `on`: as `yield`, and tests and builds also get a number of workers. A number that the caller wrote always wins.

**The mode** says how many cores all jobs together may use, and how many of them jobs may use that you can feel. The
first one that fits counts: `low` (battery, Low Power Mode or a hot Mac: 6 and 3), `here` (somebody used the Mac in the
last minute, or the minutes of `awayAfterMinutes`: 16 and 6), `away` (16 and 16).

**When something breaks** the command runs as without the pool. A front that crashes, a config that does not parse and a
lock that stays taken all end there. The reason goes into `~/.genesis-tools/logs/<today>.log`.

**What it costs**, measured on an M4 Max with 16 cores on 2026-12-31: 4 ms for a light command, 40 ms for a heavy one. Over 20,000 characters a command line is not looked at.

**What it does not see:** a program that is started by its full path or through `xcrun`, a container, and Gradle. A
`DYLD_*` variable does not reach a command behind a shim, because macOS drops it at `/bin/sh`. `tools pool missed` shows
what ran without a turn.

## Configuration

The key `pool` in `~/.genesis-tools/GenesisTools/config.json`. A key that does not parse means off.

```json
{
    "pool": {
        "state": "yield",
        "awayAfterMinutes": 1,
        "modes": { "here": { "felt": 4 } },
        "kinds": {
            "swift-build": { "cores": 6 },
            "gradle": { "cores": 8, "class": "utility", "starts": ["node *gradle"] }
        }
    }
}
```

- `state`: `off` (default), `yield` or `on`. `tools pool <state>` writes it.
- `awayAfterMinutes`: 1 to 240, default 1. `tools pool away-after <minutes>` writes it.
- `modes`: a change of `low`, `here` or `away` (`cores`, `felt`), or a mode of your own with `when`, a rule as in
  `tools macos battery rules`. Your own modes are asked first.
- `kinds`: a change of a shipped row (`cores`, `class`, `starts`, `key`, `workers`), or a new row. Run
  `tools pool install` after a change of `starts`, because the shims hold them.

Variables: `GT_POOL=off` runs one command without a turn, and the pool counts it. The pool sets `GT_POOL_JOB` for what a
job starts, and `GT_POOL_CORES` with the number of workers in the state `on`.

## For agents

- Start heavy commands as always. Do not write a number of workers and do not wrap a command.
- "pool: this waits" is no error. It starts by itself, so do not start it again.
- The person says "be nicer to my Mac": run `tools pool quiet`.
- The person ordered a measurement, and sharing would change its numbers: `tools pool skip --why "<their order>" --
  <command>`. Never for a normal test or build.
- A program that takes the slot of the pool in our own code uses `withTurn` from `@genesiscz/utils/pool/with-turn`.

## The numbers

```bash
# how the Mac feels: the time of a small loop, for each day and state
tools metrics query GenesisTools desk.felt --since 7d --group-by time:day,state --agg p50,p90,p99
# how many cores each kind really uses
tools metrics query GenesisTools pool.busy --since 7d --group-by kind,turn --agg count,p50,p90
# how long jobs waited for a key
tools metrics query GenesisTools pool.ask --since 7d --group-by kind --agg count,p50,p90,max
```

`desk.late` is how late a timer came, `pool.run` the length of a job with its repository, folder, command and outcome
(`tools pool times` shows it), `pool.gave-up` a job that ended while it waited, and `pool.skipped` a command with
`GT_POOL=off`. The state `trial` marks the hours in which only single sessions had the pool.

## Troubleshooting

- **A command behaves in another way than in your terminal.** Run it with `GT_POOL=off` in front. If that helps, run
  `tools pool off` and report the command.
- **`doctor` says "does not get the shims".** A line after the block changes PATH. Run `tools pool install` again: it
  moves the block to the end.
- **`doctor` says "older than the code".** The table of kinds changed. Run `tools pool install`.

## Related

- [tools metrics](../metrics/README.md): where the numbers are.
- [tools macos](../macos/README.md): the power rules, which decide whether a job runs at all.
- [tools daemon](../daemon/README.md): runs `pool-look`.
