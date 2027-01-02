# tools power

Says when heavy work may run on this Mac. Checks on code, background jobs and clean-ups ask one set of rules about the
battery, the heat, the load and somebody at the desk. `tools power` shows what waits now and why, keeps a log of each
change, and explains every piece of work in plain words. It holds nothing until you set a rule.

## Quick start

```bash
tools power                                         # the Mac now, the rules, and what would not start now
tools power log                                     # what began to wait and what was free again, with the reason
tools power explain "Published notes"               # what it does, what it waits for, when it last waited
tools power rules set tooling on-battery            # all background work waits while the Mac is on battery
tools power rules set "AI account limits" off       # but this one never waits
```

## The words

- **Work** has a name ("Published notes") and an id (`daemon.share-md-auto-sync`). Every command takes both. One name can
  stand for two ids: the background task and the job that it starts.
- **Checks on code** are the domain `dev`: git hooks, test runs, type checks. One that may not run is left out or refuses.
- **Background work** is the domain `tooling`: tasks of the daemon and jobs. A task asks again after 15 minutes. One that
  waits only because somebody uses the Mac runs after 20 hours at the latest.
- **A preset** is a named set of conditions. `on-battery` and `off` are built in, and you make the others.

## The log

```text
Thursday 31 December
18:09  battery → charger, 33 %
       may run again  AI account limits, Published notes
       still waits    Build folder clean-up: the battery is at 33% (under 50%)
17:40  GenesisTools pre-push
       did not run    pre-push.typecheck: the Mac is on battery
```

It writes one line for each change, so an hour on battery is two lines and not one line each minute. Somebody at the Mac
holds only work whose time has come: a clean-up of 04:30 waits at 04:30, and not each time you sit down. `tools power`
shows such a clean-up at noon too, because it answers what would happen if the work started now. `--since 3d` goes further
back, `--job "Published notes"` keeps one piece of work, `--only changes` or `--only holds` keeps one kind.
The lines are in `~/.genesis-tools/logs/<day>-power.jsonl`.

## Commands

| Command | What it does |
|---|---|
| `power [--json]` | The Mac now, the rules, problems in the config, and what would not start now |
| `power log [--since 24h] [--job <name>] [--only changes\|holds] [--json]` | What changed, newest first, and what waits now |
| `power explain [name] [--json]` | One piece of work in words; without a name, all of them |
| `power rules [--json]` | In a terminal an editor, elsewhere the presets and the rule of each piece of work |
| `power rules set <target> <preset\|off\|inherit>` | The rule of `dev`, `tooling`, a name, an id or a pattern (`pre-push.guard.*`). `off` never waits, `inherit` drops the entry |
| `power rules preset <name> --when <conditions> [--when …] [--description <text>]` | Make or replace a preset. All conditions of one `--when` must hold; one `--when` is enough |
| `power rules preset <name> --remove [--replace-with <preset>]` | Remove a preset and give its users another one |
| `power check [gate] [--assume battery,40] [--json]` | What each piece of work would do now, or on a Mac that you describe. It records nothing |
| `power gate <id> --command <text> [--where <text>] [--json]` | For scripts: exit 0 runs, 75 waits (with the sentence), 2 for an id it does not know or a task of the daemon |
| `power pause [<duration>] [--scope all\|dev\|tooling] [--reason <text>]` | Everything runs, for that time or until `start` |
| `power start`, `power resume` | End the pause |
| `power monitor [--every 5s] [--for 1h] [--record] [--json]` | One line for each read and each change. `--record` writes them into metrics |
| `power sampler [on\|off] [--every 10m]`, `power sample` | A background task that notes the battery and the watts for charts |

`tools macos battery …` is the older name of the same commands. Its exit codes stay.

## Conditions and made-up Macs

- `--when` takes, separated by commas: `on=battery|ac`, `below=<%>`, `adapter-below=<W>`, `draining`,
  `lid-closed[=false]`, `keep-awake[=false]`, `keep-awake-by=<app|app>`, `low-power[=false]`, `hot`,
  `system-above=<W>`, `wall-below=<W>`, `in-use=<min>` (the keyboard or the pointer was used in the last N minutes and
  the screen is not locked), `load=<n>` (the load of the last minute is over n for each core; 1 is a Mac that is just
  full). `power rules` prints the current list.
- `--assume` takes `ac`, `battery`, a percent, `lid-closed`, `lid-open`, `low-power`, `hot`, `in-use`, `away`,
  `load=<n>`, `keep-awake=<app|app>`, `adapter=<W>`, `wall=<W>`, `system=<W>`, laid over the real reading.
- `GT_POWER=off <command>` runs one command whatever the rules say. With `CI` set everything runs.
- A Mac that does not say how it is holds nothing: the work runs, and the day log says what could not be read. One
  exception: when the Mac gives no time of the last input and does not say that the screen is locked, `in-use` counts it
  as used and holds the work.

```bash
tools power rules preset battery-under-90 --when on=battery,below=90
tools power rules preset busy --when load=2 --when in-use=10
tools power rules set pre-push.biome off
tools power check --assume battery,40
tools power pause 2h --reason "release day"
```

## Where it is saved

The rules are under `power` in `~/.genesis-tools/GenesisTools/config.json`, a pause in
`~/.genesis-tools/GenesisTools/power-state.json`, and the last answer of each piece of work in
`~/.genesis-tools/power/held.json`. Each piece of work that had to wait is also counted in `tools metrics`
(`gate.held`).

## For developers

The code is in `src/utils/power/`. A fact about the Mac, a condition and a name are one file or one call each
(`definePowerDetector`, `definePowerCondition`, `definePowerGate`): see `.claude/rules/power.md`.
