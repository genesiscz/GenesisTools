# tools work

One store of work items: handoffs, their tasks, things an agent saw and did not fix, epics and todos, with typed
references between them. The library is `src/utils/work/` (package code); this folder is the command line and the
adapters of its ports.

## The store

- `~/.genesis-tools/work/work.db` (SQLite, WAL). Rows are the truth; `applyChange` is the only writer of item rows
  and writes a journal entry (`changes`) in the same transaction.
- An item has a type (`epic, handoff, feature, bug, incident, task, test, cleanup, check, idea, risk, limit, todo`)
  and a state (`spotted, open, active, done, dropped, reopened`).
- References: `parent` (at most one, the plan tree), `member` (a handoff holds an item in a slot such as `t5`),
  `related`, `duplicate-of`, `recheck-of`, `follow-up-of`, `blocks`, `spotted-in`.
- Ids: a new item is `w_` plus 8 characters. A task born in a handoff keeps `h_x:t5` for good. Every command takes
  an id or `<handoff>:<slot>`.

## Handoff storage

The work database is authoritative for handoff rows and events. The handoff executor folds tasks, ticks, claims and
text into that database. It copies new events to the legacy JSONL log for rollback. Work sends member actions through
the same executor. Types, severity, parents, references, pointers and spotted items are written directly to Work.

After a change of the hook, restart the long-running processes (the hosted MCP child, the dev-dashboard server, the
hub server, `tools handoff watch`), then:

```bash
tools work migrate backfill     # safe to repeat
tools work doctor --parity      # a pure read: 0 differences expected
```

## Commands

```text
tools work spot "<title>" --type <type> [--where <path:line>] [--why "<text>"] [--user-sees "<text>"]
     [--severity <level>] [--cost "<text>"] [--existed-before] [--production] [--during <ref>]
tools work add "<title>" --type <type> [--parent <ref>] [--under <handoff>] [--for <who>]
     [--start <day>] [--due <day>] [--estimate <hours>]
tools work edit <ref> [--type] [--severity] [--parent | --no-parent] [--for] [--title] [--where] [--why]
     [--user-sees] [--during] [--start | --no-start] [--due | --no-due] [--estimate | --no-estimate]
tools work move <ref> [--parent <ref> | --no-parent] [--before <ref>] [--after <ref>]
tools work outline [--project <p>] [--root <ref>] [--depth <n>] [--q "<text>"] [--closed] [--state] [--type] [--tag]
tools work facets [--project <p>] [--root <ref>]
tools work link|unlink <ref> <related|duplicate-of|recheck-of|follow-up-of|blocks> <ref>
tools work list [--project <p>] [--under <ref> [--deep]] [--top] [--q "<text>"] [--spotted-in <handoff>]
     [--state <s,…>] [--type <t,…>]
     [--tag <t>] [--severity <l,…>] [--worker <me|session>] [--fields …] [--json]
tools work show <ref> [--section body|log|refs|context]      tools work dump <ref> --out <file>
tools work triage [--project <p>]
tools work accept <ref,…> [--type] [--severity]      tools work drop <ref,…> --why "<text>"
tools work handoff "<title>" --from <ref,…> [--target <agent>]
tools work finish <ref> --proof "<text>" [--commits <sha,…>]
tools work log <ref> --result <fixed|partly|failed|limit> [--note "<text>"] [--measured "<number, unit, target>"]
tools work reopen <ref> --why "<text>" [--deliver never]
tools work comment <ref> "<text>"
```

Also: `tree`, `context`, `config` (`config set <path> <json>`), `claim`, `release`, `comment`, `batch`, and the admin
commands `dump`, `migrate backfill`, `doctor --parity`.

Every write takes `--request-id <id>` (a repeat returns the stored reply), `--dry-run` (writes nothing),
`--owner-said "<words>"` (records the words in the journal) and `--override "<why>"` (does a write that a role rule
refuses, see below). The MCP tools and the node REPL take the same options beside the params, as `requestId`,
`dryRun`, `ownerSaid` and `override`: `await work.finish({ ref, proof, override: "<why>" })`. Every command takes
`--json` (the whole reply object), `--json-compact`, `--toon`, `--md` or `--format <f>`. Warnings and next actions go
to stderr.

## The tree and the manual order

An item hangs under its `parent`, on any number of levels, or in a slot of a handoff. `outline` gives the whole tree
of a project or of one item (`--root`) in order: each row has its depth, the row above it and the count of open and
all items below it. A filter keeps the path to each match and marks it `(path)`. `list --under <ref> --deep` gives
every level as a flat list, `list --top` only the tops, and `show` prints the path above an item and its children.

`move` puts an item under another parent (`--no-parent` takes it out) and gives it a place in the manual order
(`--before <ref>`, `--after <ref>`). The order is one for the whole store, so the tree and a board column agree. A
move changes no revision and no update time, and a connector does not send it. `--start`, `--due` (both
`YYYY-MM-DD`) and `--estimate` (hours) are optional planning fields; `--no-due` clears one.

## Batch

`batch` runs several writes in order and stops at the first one that fails, so ten edits are one call instead of ten.
Its option `--calls` is a JSON array of `{"method": "<verb>", "params": {…}}`. `params` holds the arguments and flags
of the verb as camelCase keys: `ref`, `refs` as an array, `parent`, `userSees` for `--user-sees`. A verb with a dash is
one word (`addMember`). A call may name any verb that writes: `configSet`, `spot`, `add`, `edit`, `move`, `link`, `unlink`, `accept`, `claim`, `release`, `finish`, `drop`, `comment`, `log`, `reopen`, `pair`, `unpair`, `pull`, `sync`, `addMember`, `handoff`.

```bash
tools work batch --calls '[{"method":"edit","params":{"ref":"w_a","parent":"w_epic"}}]' --dry-run
```

`--dry-run` checks every call and writes nothing. Replace `w_a` and `w_epic` with real refs: as written, the dry run
stops at the first call with `NOT_FOUND`.

## Role rules and the override

Each write checks a role rule of the item's type. By default anyone may spot, comment, log, reference and reopen.
Finish, edit and drop of an epic or a note (idea, risk, limit) need a lead or the owner, and nobody may claim a note.
Accept needs the poster, a lead or the owner, and an idea needs the owner. A handoff has its own rules.

A refused write answers `ROLE_REFUSED`. When an override is allowed, repeat it with `--override "<why>"` (MCP and
the node REPL: `override`). By default anyone may override a refused `finish` or `drop`, and nobody may override
any other verb. A rule that names nobody is never overridden, and neither is an item held in a handoff slot.

```bash
tools work finish w_ab12cd34 --proof "merged in owner/repo#42" --override "the owner asked me to close it"
```

Turn it off or on per type in the rules: `rules.types.<type>.overrides.<verb>` takes `"anyone"` or a list of roles
(`[]` turns it off). `tools work config` prints the effective `override` line of each verb beside its `write` line.

Each change of an overridden write carries two stamp facts: `role-override` (the reason) and `role-override.rule`
(the rule and the roles the session held). The actor of the change says who did it. `tools work show <ref> --section
log` ends that log line with `[override: <why>; <rule>]`, and `--section context` prints the stamp.

## One method table, four doors

`workApi` (`src/utils/work/api.ts`) lists every method once. `toCliCommands` makes the commands above from it, the
MCP group `work` (enabled by default, `src/work/mcp/genesis-tools.ts`) serves `work_context`, `work_list`, `work_show`,
`work_spot`, `work_reopen` and `work_write { method, params }`, and the node REPL toolset `work` answers
`await work.list({ project: "GenesisTools" })` with the reply object. Each method has a formatter in
`src/utils/work/formatters.ts`; a method without one does not compile.

- `spot` pairs the item with `--during`, else with the caller's one live claim, else with the live claim of its lead
  (a native subagent shares its session; a delegated T3 child finds its parent thread's session). With none it
  warns `CONTEXT_MISSING`.
- `triage` is the dangling check: spotted and not judged; spotted during a handoff that is finished; reopened with no
  live worker; active with a worker that is not alive. Each row carries its context and its next actions.
- `reopen` moves the item, sends the reason to the last finisher (else the last claimer) with the key
  `work-reopen:<item>:<seq>`, and records the receipt: `delivered`, `queued`, `nobody-alive` or `unknown`. An unknown
  outcome is never sent again.

## Connectors

A project's `rules.connectors.<id>` section turns a connector on (`enabled`), gives its `settings`, the types it makes
outside (`createTypes`; empty makes nothing, and `sync` says so) and who may push each type (`push`). `scope` limits
which new items it makes: the tasks of a handoff only with `scope.handoffTasks: true`, and, when `scope.under` or
`scope.tags` is set, only items under one of the listed ids or carrying one of the listed tags. A paired item always
syncs. The tracker connector sends an item's parent as the outside task's parent, its links as task links (a link the item
drops is deleted outside when the connector made it; a link made by hand there stays), and cuts a title over `settings.titleLimit` (500) with the full title at the top of the body.

- **Types.** `settings.types` maps a local type to the tracker's type (defaults: feature story, incident bug, test
  qa, check qa, risk watch, epic, bug, task and todo as they are, the rest task). When the two differ, the task gets
  the label `settings.typeLabel` (`type:{type}`; an empty string turns it off), and a pull reads the local type
  back from it.
- **Body.** An item without a body sends its fields (where, why, what a user sees, cost, measured), closed by a
  comment with the hash of the text. A later push replaces the outside body only when it is empty or still that
  untouched text, so a description written by hand outside stays. A pull does not count the untouched text as drift.
- **No silent overwrite.** Before an update the tracker reads the task and compares, per fact (title, body, type,
  parent, state), what it last wrote there, what the task holds now, and what this side holds. It writes a fact only
  when the task still holds what it last wrote. A fact edited outside stays as it is: the pairing turns `drift`, the
  pass prints both values, and every later pass lists the items that differ. Settle one with
  `tools work sync --resolve <id> --take ours` (write this side outside) or `--take theirs` (copy the outside here),
  `--facts title,body` to narrow it, or `--resolve all`. A pairing made before this check has no record of what was
  written, so only an empty outside value is written for it until each fact once matches.
- **Rate limits.** A door call refused with `rate_limited` waits and tries again in the same pass (the server's
  Retry-After when it names one, else a pause that doubles from 1 s to 30 s, at most 8 tries), and the calls after it
  start with that pause. A long pass renews the sync's lease as it goes.
- **Who pushes.** By default anyone pushes a work item; an epic, a handoff and a note (idea, risk, limit) need the
  session that made it, a lead or the owner, as their edits do. A move under another parent is a reference: any
  session may write it (`tools work edit <id> --parent <epic>`), and its push is not held.

`tools work sync` prints each held or failed item with its reason, and what it did not make and why. A held item
comes back in every later pass until `sync --release <id>` pushes it. `--dry-run`
lists the items a pass would make, update and hold, and sends nothing. `--all` pushes every paired item again, for
example after a connector learns a new fact.
