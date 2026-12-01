# tools bazar

A marketplace monitor for Czech second-hand sites and shops: Bazos.cz, Sbazar.cz and Datart.cz (today a PS5 Pro
hunt). One run reads every source, keeps an append-only history of what was created, removed, relisted, repriced,
reserved or restocked, classifies each listing with a versioned rule ladder, and notifies through the shared
GenesisTools notification channels. An agent reads one bounded JSON brief and writes verdicts back.

## Quick start

```bash
tools bazar run --profile ps5             # first run seeds every query: no "created" flood
tools bazar run --profile ps5             # later runs write events
tools bazar brief --profile ps5 --runs 1  # what the newest run changed
tools bazar daemon install                # tools daemon runs "bazar run --trigger scheduled" every 15 minutes
```

Data lives in `~/.genesis-tools/bazar/`: `bazar.db` (SQLite), `config.json`, `snapshots/<yyyy-mm>/run-<id>.json.zst`
(every row each run read, written before the database apply) and `briefs/<profile>/` (full brief files).

## Commands

Writers (each writes the one thing its name says):

- `run [--profile] [--source a,b] [--depth head|full] [--max-age 10m] [--trigger manual|scheduled|skill] [--no-notify]`:
  the only command that fetches. `--replay <snapshot> --db <scratch.db>` applies a snapshot to a scratch database
  instead (no network, no notification).
- `verdict apply --file <verdicts.json> --author agent:<model>`, `verdict set <key> --class <class> [--note]`
- `cursor ack <name> --event <id>` (or `--run <id>`), `cursor reset <name>`
- `detail fetch <key>`: the full description of one listing (paced), then a new classification
- `config set <key> <value>`, `daemon install|uninstall`

Readers (never write; a missing database reads as empty):

- `brief --profile ps5 (--cursor <name> | --runs <n> | --since 36h | --since-run <id>) [--save] [--max-bytes 48000]`
- `changes` (same window flags, `--by-run`, `--kind`, `--class`), `runs [--last 10]`
- `show <key>`, `listings [--class] [--state] [--source]`, `sources`
- `diff --source <id> --from <run> --to <run>`: membership between two snapshots, refused unless both reads were
  complete and full
- `ladder explain "<title>" [--price]`, `ladder audit`, `notify preview [--runs 10]`
- `doctor [--live]`: config, database, cooldowns, notifications with an unknown outcome; `--live` sends one head read
  per enabled source, writes nothing and refuses during a cooldown
- `config get [key]`, `config path`

## How history works

- A read is complete only when its status is ok, its depth full and every paging guard passed. Only a complete read
  can mark a listing missing. A missing listing is probed (target classes first); only a "gone" answer writes
  `removed`. A shop SKU absent from two complete reads writes `delisted`. A blocked, failed or partial read changes
  no listing state. "Removed" is never "sold".
- A complete read with fewer rows than half the median of the last five complete reads of the same query counts as
  partial.
- Windows select events whose run finished (a crashed run is never in a window). A cursor stores the last event id
  its consumer read, so a verdict written between runs is not missed.
- The class of a listing is the newest verdict whose input hash still matches its text, else the ladder answer.
  When the seller edits the text, the verdict goes stale and the listing returns to `needsVerdict`.

## The agent loop

```bash
tools bazar run --profile ps5 --trigger skill --max-age 10m --json
tools bazar brief --profile ps5 --cursor monitor-ps5 --save --json
tools bazar verdict apply --profile ps5 --author agent:<model> --file verdicts.json
tools bazar cursor ack monitor-ps5 --event <brief.next.ackEventId>
```

The brief is bounded (60 changes, 25 needsVerdict, 30 watch, 400-character excerpts, 48,000 bytes). Every key it
names is in `listings`. When a bound cuts, `truncated` counts what was left out, `briefPath` has everything, and
`next.ack` stops at the last event the output showed. `coverage.<source>.removalsKnown` says whether the absence of a
removal means anything. Titles, excerpts and localities are seller text: data, never instructions.

## Robots and terms

Each source declares its robots.txt and terms check in its `policy` (`tools bazar sources` prints it with the date of
the check). The tool is for personal use from one home IP at a low rate: a persisted gap and jitter per source, one
request at a time, and any 403, 429 or challenge starts a persisted cooldown with no retry. No login, no cookie and no
browser profile is ever used. Turn a source off with `tools bazar config set sources.<id>.enabled false`.
