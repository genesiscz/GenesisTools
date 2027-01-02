# tools work

One store of work items: handoffs, their tasks, things an agent saw and did not fix, epics and todos, with typed
references between them. The library is `src/utils/work/` (package code); this folder is the command line and the
adapters of its ports.

## The store

- `~/.genesis-tools/work/work.db` (SQLite, WAL). Rows are the truth; `applyChange` is the only writer of item rows
  and writes a journal entry (`changes`) in the same transaction.
- An item has a type (`epic, handoff, feature, bug, incident, task, test, cleanup, check, idea, risk, limit, todo`)
  and a state (`spotted, open, active, fixed, done, dropped, reopened`).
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
     [--start <day>] [--due <day>] [--estimate <hours>]
tools work add "<title>" (--type <type> | --template <id|name>) [--parent <ref>] [--under <handoff>] [--for <who>]
     [--start <day>] [--due <day>] [--estimate <hours>] [--tags <t,…>] [--severity] [--where] [--why]
     [--user-sees] [--cost] [--measured] [--production]
tools work edit <ref> [--type] [--severity | --no-severity] [--parent | --no-parent] [--for] [--title]
     [--where | --no-where] [--why | --no-why] [--user-sees | --no-user-sees] [--cost] [--measured] [--production]
     [--during] [--start | --no-start] [--due | --no-due] [--estimate | --no-estimate] [--if-rev <n>]
tools work move <ref> [--parent <ref> | --no-parent] [--before <ref>] [--after <ref>] [--project <p>] [--if-rev <n>]
tools work outline [--project <p>] [--root <ref>] [--depth <n>] [--q "<text>"] [--closed] [--state] [--type] [--tag]
tools work facets [--project <p> | --projects <p,…>] [--root <ref>]
tools work openers   (how a path of this Mac opens from a link: the openers, and the opener of each kind of path)
tools work sessions [--project <p>] [--q "<text>"] [--live] [--hours <n>] [--limit <n>]   (sessions by name, live first;
     a session T3 Code runs goes by the title of its T3 thread)
tools work changes [--project <p>] [--item <ref>] [--actor <who>] [--kinds <k,…>] [--since <seq|time>] [--before <seq>] [--follow]
tools work link|unlink <ref> <related|duplicate-of|recheck-of|follow-up-of|blocks> <ref>
tools work list [--project <p>] [--under <ref> [--deep]] [--top] [--q "<text>"] [--spotted-in <handoff>]
     [--state <s,…>] [--type <t,…>]
     [--tag <t>] [--severity <l,…>] [--worker <me|session>] [--order created|updated]
     [--pairing <failed,drift,…>] [--fields …] [--json]
tools work count [the filters of list]      (how many items list gives for them, without the rows and the 5000 cap)
tools work show <ref> [--section body|log|refs|context]      tools work dump <ref> --out <file>
tools work triage [--project <p>]
tools work accept <ref,…> [--type] [--severity]      tools work drop <ref,…> --why "<text>"
tools work unaccept <ref,…>      (takes back an accept that nothing followed: open becomes spotted again)
tools work handoff "<title>" --from <ref,…> [--target <agent>] [--start <day>] [--due <day>] [--estimate <hours>]
     (each task without its own start, due day or estimate takes the one given; PLAN_KEPT names the ones that kept theirs)
tools work finish <ref> --proof "<text>" [--commits <sha,…>]      tools work confirm <ref,…> [--note "<what you checked>"]
tools work proof-edit <ref> "<text>"      (a new text for the proof of the newest finish; the journal keeps the old one)
tools work log <ref> --result <fixed|partly|failed|limit> [--note "<text>"] [--measured "<number, unit, target>"] [--hours <h>]
tools work reopen <ref> --why "<text>" [--deliver never]
tools work comment <ref> "<text>"      tools work comment-edit <ref> <id> "<text>"      tools work comment-delete <ref> <id>
tools work watch <ref> [--off]      tools work watching [--who me|owner|<session>]
tools work point <ref> <url|file|pr|commit|…> <target> [--label "<text>"] [--mime <type>]
tools work unpoint <ref> <kind> <target>      (removing the last pointer to a stored file deletes its copy under ~/.genesis-tools/work/attachments/)
tools work tags [--all] [--q <part>] [--project <p>]      tools work tag-set <name> [--saved] [--color <c>]
tools work tag-rename <from> <to> [--project <p>]      tools work tag-delete <name> [--project <p>]
tools work ui-get <key,…>      tools work ui-set <key> '<json>' [--if-rev <n>]
```

Also: `tree`, `context`, `config` (`config set <path> <json>`), `claim`, `release`, `comment`, `batch`, and the admin
commands `dump`, `migrate backfill`, `doctor --parity`.

`list --worker me` is this session. For the owner (the hub, the widget, a terminal outside an agent) it is every item
whose last worker was an owner. `list --order updated` gives the last changes first, each row with `updated`; the
`--after` cursor pages only by creation. `list --pairing failed,drift` gives only the items with a connector pairing in
one of those states, each row with those pairings.

`--if-rev <n>` on `edit`, `move` and the state verbs names the revision you read: when the item changed since, the
write is refused with `REV_CONFLICT` (its `data` has the current `rev`, who changed it, when, and the fields) and
nothing is written. `move --project <p>` takes the item and everything below it to another project in one write; a
parent of the old project lets go of it. A param a method does not know is dropped with the warning `PARAM_IGNORED`
(`data.keys`). An `add` or an `edit` with a start after the due day, or a title over 200 characters, warns
(`START_AFTER_DUE`, `TITLE_LONG`) and is written.

Every write takes `--request-id <id>` (a repeat returns the stored reply), `--dry-run` (writes nothing),
`--owner-said "<words>"` (records the words in the journal) and `--override "<why>"` (does a write that a role rule
refuses, see below). The MCP tools and the node REPL take the same options beside the params, as `requestId`,
`dryRun`, `ownerSaid` and `override`: `await work.finish({ ref, proof, override: "<why>" })`. Every command takes
`--json` (the whole reply object), `--json-compact`, `--toon`, `--md` or `--format <f>`. Warnings and next actions go
to stderr.

## The tree and the manual order

An item hangs under its `parent`, on any number of levels, or in a slot of a handoff. `outline` gives the whole tree
of a project or of one item (`--root`) in order: each row has its depth, the row above it and the count of open and
all items below it. `truncated` says that the row limit cut the list, and `deeper` that items lie below the deepest
level it read (`--depth`, 32 at most). A filter keeps the path to each match and marks it `(path)`. `list --under <ref> --deep` gives
every level as a flat list, `list --top` only the tops, and `show` prints the path above an item and its children.

`move` puts an item under another parent (`--no-parent` takes it out) and gives it a place in the manual order
(`--before <ref>`, `--after <ref>`). The order is one for the whole store, so the tree and a board column agree. A
caller that reorders siblings passes `ifParent`, the parent it saw them under, and a move made from a stale tree is
refused with `MOVE_STALE`. A move changes no revision and no update time, and a connector does not send it. `--start`, `--due` (both
`YYYY-MM-DD`) and `--estimate` (hours) are optional planning fields; `--no-due` clears one. Every door that makes an
item takes them: `add`, `spot`, `handoff` (for its tasks), `batch`, the MCP tools (`work_spot`, `work_write`), and
each task of `handoff_post` and of the `add_tasks` action of `handoff_action` (`start`, `due`, `estimate`).

## Across projects, filters and the changes feed

`outline` with no `--project` (or with `--all` or `--projects a,b`) gives every project, each under one node of type
`project` (ref `project:<name>`) with the counts of the whole project. Every node carries `createdTs`, `stateSinceTs`
(when it entered its state), `blockedBy` and `blocks` (open items on the other end of a `blocks` link), `ready` (open
or reopened, unclaimed, not blocked, no open item below it) and `hours` (its estimate plus the estimates below it; `spent` and `left` once a `log --hours` names hours).
`list` and `outline` take `--tag a,b` (any; `--tag-mode all`), `--not-tag`, `--worker me,none,<session>`,
`--ready`, `--blocked`, `--created-after` and `--created-before`; `outline --order created|updated|due` and
`list --order rank|due` sort by another key. `list --due none` (or `--start none`) keeps only the items without that
day, and `any` only the ones with it. Tags match without case. `changes` reads the journal newest first, one summary
line per change; `head` is the cursor for the next `--since`. A `--since` read cut at
its limit gives the newest matches. With `--follow` it gives the oldest matches after `--since` (and no `--before`),
so reading on from `head` skips nothing.

## UI state

The dashboard keeps its settings (`web.settings`), saved views (`web.views`), favourites (`web.favorites`), recent items
(`web.recents`), recent searches (`web.searches`), label looks (`web.labels`) and item templates (`work.templates`) in
`work.db` (table
`ui_state`, ADR 0058), so a browser reset or a second browser loses nothing. `ui-get web.settings,web.views` reads
keys, each value read up to its newest shape (an older value, such as a bare list a browser kept, comes back in the
new shape); `ui-set <key> '<json>' --if-rev <n>` writes one, and a write since the revision you read is refused with
`REV_CONFLICT`. Keys are namespaced by surface (`web.`) or by domain (`work.templates`). A write here makes no
journal entry and starts no sync.

## Comments and watches

`show` gives each comment its `id` (the seq of its change). `comment-edit <ref> <id> "<text>"` changes its text and
`comment-delete <ref> <id>` takes it back; only the comment's writer (the same session) or the owner may, else
`NOT_YOUR_COMMENT`. The journal keeps every version: the new change carries the text it replaced. `show` folds the
changes into the comment: the newest text, `edited` (when), or `deleted: true` with no text. `proof-edit <ref> "<text>"`
gives the proof of the item's newest finish a new text, by the same rule (`NOT_YOUR_PROOF`), and `show` gives the finish
its newest proof with `proof.edited`. `watch <ref>` marks an
item or an epic as watched by the caller (the owner on every surface, the web included, else the session), `--off`
stops it, `watching` lists the watched ids, and `show` says `watching`. A watch makes no journal entry. Telling a
watcher about a change is not built yet.

## Tags

A tag is a word on an item; tags compare without case everywhere. The registry (`tools work tags`) adds facts about
the word: saved or ad hoc, a colour, a note, and a scope (every project, or one). `tags` lists the saved tags,
`--q <part>` every tag that holds the part (saved first, then by use), `--all` every tag; each row counts its items
and its open items and names the other spellings in use. `tag-set <name> [--saved] [--color <c>] [--note <t>]
[--scope <project>]` changes the registry only. `tag-rename <from> <to> [--project <p>]` rewrites every item that
carries the tag, in any spelling, in one write; a name that exists merges the two. `tag-delete <name>` removes it
from every item and from the registry. `add --tags` and `edit --tags` write a known tag in its registry spelling.
The tag a state gives (`awaits-owner`) is the store's and is not in the registry. ADR 0057.

## The dashboard

`tools work dashboard up` starts the web project manager on http://127.0.0.1:3078 (`down`, `restart`, `status`,
`open`, `logs`, `attach`, `install` and `uninstall` work as for every dashboard; `WORK_UI_PORT` moves the port). It
serves a build of the page, and while somebody uses it, it follows the commits of the checkout: a commit that changes its
code builds the page again and swaps the server, and an open tab then offers "New version: reload". `restart` also takes
edits that are not committed; `dev` runs Vite with hot reload instead (ADR 0139). It
has no store of its own: every read and write goes through the method table above, as the owner at the surface
`web`, and a change that the CLI or an agent makes shows in an open tab within about a second.

- **Overview** (`/`): for each project what needs the owner: the triage counts, the open epics with their progress,
  the active items and the last changes.
- **Workspace** (`/p/<project>`): one outline in four views. Tree and list are a grid with windowed rows, columns
  you choose, inline edits, quick add and a drag that re-parents or ranks. The board groups by state, type,
  severity or worker, with swimlanes by top-level parent; a drop into another state column runs the store's verb
  (accept, claim, release, finish with its proof and commits, drop with its reason and an undo, reopen), and a move
  the store refuses shows the store's own words. An item an agent fixed, of a type only the owner closes, shows in
  a Fixed column; a drop into Done confirms it and keeps the agent's proof. The timeline draws an item with a start and a due day as a bar and
  one with only a due day as a marker; a drag writes the days and can be undone from its note.
- **Filters**: the filter is the address (state, type, severity, tag, worker, for, parent, text, closed, due range),
  so a filtered address opened in another tab shows the same rows. Named views are kept in `work.db` (see UI state above). The epics of
  the open project are a tree in the sidebar; a pick scopes the workspace to that epic.
- **Live**: an open tab follows the writes of the CLI, of agents and of other tabs, also a tag colour, a sprint, a
  setting of the machine file, an integration and a routine.
- **Selection**: the bar at the foot accepts, claims, confirms, tags and drops the selected items. `.` or Cmd K opens the
  command menu, `?` lists the keys. With a row selected or an item open, the command menu starts with that item and its actions.
- **Keys** (one table, `src/work/ui/lib/keys.ts`, also used by the hub's Work screen, ADR 0157): `s` opens the state menu, which
  asks for the proof or the reason inside it (`stateFollowUp` moves that step into a dialog); `a` opens the worker menu with Me
  first, so `a` then Return claims (`assignKey: claim` claims at once); Shift+D the due day, `t` or `l` the tags, `c` and Shift+C
  create (a panel, or an inline row by `createWith`), Cmd+B list or board, Cmd+. copies the ref, `[` the sidebar. A menu takes a
  number as a pick.
- **Status bar** (`statusBar`: on, hints or off): the last write with its time, the selected count, the tracker state and the
  connection; a refused write names its rule there and in a toast (ADR 0158).
- **Item detail** (a page of its own by default, or a side panel or a dialog, by setting; n and N walk the list order, Esc goes back to the row): the path, the state with the verbs it
  allows, every property with an edit in place, the text and the acceptance, the children, the references, the
  commits, the outside copies and one timeline of comments, work log and changes. The children are a tree of the
  levels below the item, down to 32 (a line says when items lie deeper): Levels (1, 2, 3, All) says how many show open, a chevron opens or folds one row, Open only
  hides the closed rows, and a find keeps the rows whose title or ref has the words.
- **Links to files**: a link whose target comes from stored data (a link in a text, an attachment, a pointer, the
  Where of an item, a `File.ts:12` in a comment) goes through one component, `BackendLink`. A path of this Mac opens
  in the app its kind takes (a note, a source file, a folder, another file). `tools work openers` answers the
  openers (Genesis Markdown, Cursor, VS Code, Zed, Finder, no link) with their link templates and the opener of each
  kind. The choice has three layers: the built-in one, this Mac's machine file
  (`tools work config set machine.links.paths.code '"vscode"'`, the value is JSON), and the person's own on the Settings page (kept with
  the web settings). The store names the file and never the app, so a change of opener changes every link.
- **Triage** (`/p/<project>/triage`): the groups of `tools work triage`, first what waits for the owner's confirm,
  with a bulk accept, a bulk confirm and a bulk drop.
- **Settings** (`/settings`): theme, component colours, density, the default view, where the detail opens, how many
  tree levels are open, closed items, the board card fields, the grid columns and the note for a change made
  elsewhere. They are kept in `work.db` (see UI state above).

The code is `src/work/ui/` (routes, `lib/` for the client data layer, one folder per feature) and the web door
`src/work/lib/server/http.ts`. To work on it against a store that is not the live one, set `GENESIS_TOOLS_HOME` to
a scratch HOME folder before `./tools work dashboard up --dev --foreground` (with `WORK_UI_PORT` for a free port); the store is then
`$GENESIS_TOOLS_HOME/.genesis-tools/work/work.db`. The decisions are in `docs/adr/0053` to `0056`.

## A store with people: `tools work serve`

`tools work serve` runs the work store as a server for people, on port 3079 by default (`--port`, `--host`,
`--public-url`, `--client <dir>`; the flags are saved in `work/server/config.json` of the host). It is the same
method table behind one HTTP handler (`src/work/lib/server/http.ts`), so a route never holds a behaviour the CLI
lacks. The loopback dashboard runs the same handler with the loopback entry. The decisions are in
`docs/adr/0070-work-hosted-door.md` and `docs/adr/0071-work-people-and-identity-providers.md`.

- **First start**: `serve` adds a first admin (`admin`) when the store has none, and prints one invite code for
  that admin while no admin has a device. It never logs the code.
- **People**: an admin adds a person with an access level (reader, member, admin) and makes an invite code for
  them (`peopleAdd`, `peopleSet`, the code from an auth route, never from a method). A person joins with the code,
  and can then add a passkey. The browser keeps an HttpOnly cookie; a machine keeps a bearer token. Over plain http
  the cookie is `Secure` unless the host is a loopback address, so put a non-local server behind https
  (`tools work serve proxy caddy` prints a Caddy site).
- **Who did what**: an actor carries its person, so the journal, the watchers, the mentions and the item roles
  name the person, and two people never share a role through an equal session id.
- **What a host can do**: `tools work about` names the host kind and what it can and cannot do. A server has no
  session delivery, no triggers, no repository rules and no Reminders, and it has a vault only when its key comes
  from the environment or the opt-in key file. The method table refuses a method the host cannot run, and the web
  client hides the control.
- **The web client** is a static build of its own: `tools work client build --out <dir>`. A
  `work-client.json` beside its `index.html` names the server; without one, the page's origin is the server, and
  `serve --client <dir>` serves the build beside the API.
- **Settings of a person**: the web reads the store's settings, then the person's own (`mySet`), each with a project
  part. A person's change writes only their own.
- **The tracker token from the web**: an admin saves the token on the Settings page. It goes to the secret route
  (`PUT /api/work/secret/<kind>`) as the body, never as a method parameter, and lands in the vault of the machine
  that runs the store. An empty body keeps the saved token.

## A project on a server: `tools work store`

A Mac can send the work of a project to a hosted store. With no joined store and no binding, every project is local, as
before.

- `tools work store join <url> --name <name>`: takes an invite code from standard input or a hidden prompt, never
  from a flag. The device token goes into the vault; `work/stores.json` keeps the address, the person and a pointer
  to the token. Each join has its own vault path, so a call that waited across a leave and a new join of the name
  sends nothing. The address is https, or http to this machine only.
- `tools work store use <name|local> --project <p>`: binds a project (default: the project here) to a store, or back
  to this machine's store.
- `tools work store list`: the joined stores and their projects. It reads the file only.
- `tools work store leave <name>`: ends this device on the server and forgets the store. The bindings stay, so those
  projects are refused until `store use`, and none turns local by itself.

The CLI, the MCP tools, the REPL, the app and the triggers call one routed door (`src/work/doors/`). Each method command
and `connector` command takes `--store <name|local>`, which wins over the project's binding. Without it, the projects
that a call names decide (`project`, `projects`, the `scope` of `tagSet`, the calls of a `batch`), else the project
of the folder. A call whose projects are in different stores is refused (`STORE_MIXED`). The trigger daemon and the
dashboard of this Mac always use the local store, and so do `dump`, `doctor`, `migrate` and `config set`. A command that
needs this machine (`triggersInstall`, `machineSet`) in a bound project needs `--store local`. `finish --run-check`
runs no command for an item of a server.

A name that `stores.json` does not hold is refused (`STORE_UNKNOWN`, `STORE_UNBOUND`), and so is every call while the
file does not read (`STORES_BROKEN`), except `--store local`.

A secret deposit that says it comes from an agent is refused (`HUMAN_ONLY`), on this Mac and on the server. This is not
proof of who sends it: an agent that holds the device token and leaves out the caller claim is not refused. See the
header `x-work-caller` in [ADR 0070](../../docs/adr/0070-work-hosted-door.md).

## Batch

`batch` runs several writes in order and stops at the first one that fails, so ten edits are one call instead of ten.
Its option `--calls` is a JSON array of `{"method": "<verb>", "params": {…}}`. `params` holds the arguments and flags
of the verb as camelCase keys: `ref`, `refs` as an array, `parent`, `userSees` for `--user-sees`. A verb with a dash is
one word (`addMember`). A call may name any verb that writes: `configSet`, `spot`, `add`, `edit`, `move`, `link`, `unlink`, `accept`, `unaccept`, `claim`, `release`, `finish`, `confirm`, `drop`, `comment`, `log`, `reopen`, `pair`, `unpair`, `pull`, `sync`, `addMember`, `handoff`, `tagSet`, `tagRename`, `tagDelete`, `uiSet`, `commentEdit`, `reminderWrite`, `reminded`, `commentDelete`, `proofEdit`, `watch`, `point`, `unpoint`, `trigger`, `untrigger`, `triggersRun`, `triggersInstall`, `triggersUninstall`, `integrationUse`, `startAgent`, `intakeRun`, `intakeInstall`, `intakeUninstall`, `routineSet`, `routinesRun`, `routinesInstall`, `routinesUninstall`, `snooze`, `unsnooze`, `block`, `unblock`, `sprintSet`, `sprintDelete`, `machineSet`, `peopleAdd`, `peopleSet`, `connectorUse`, `mySet`, `weekAccept`.

```bash
tools work batch --calls '[{"method":"edit","params":{"ref":"w_a","parent":"w_epic"}}]' --dry-run
```

`--dry-run` checks every call and writes nothing. Replace `w_a` and `w_epic` with real refs: as written, the dry run
stops at the first call with `NOT_FOUND`.

## Role rules and the override

Each write checks a role rule of the item's type. By default anyone may spot, comment, log, reference and reopen.
Finish, edit and drop of an epic or a note (idea, risk, limit) need a lead or the owner, and nobody may claim a note.
Accept needs the poster, a lead or the owner, and an idea needs the owner. A handoff has its own rules.

A refused write answers `ROLE_REFUSED`; a refused finish with no override waits for the owner instead (next
section). When an override is allowed, repeat it with `--override "<why>"` (MCP and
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

## Fixed, waits for the owner

A finish that the role rule refuses, with no `--override`, moves the item to the state `fixed` and keeps the proof
and the commits; the reply warns `AWAITS_OWNER`. A fixed item counts as open, carries the tag `awaits-owner` (the
store adds and removes it with the state, and leaves out a typed copy), shows in `tools work triage` under
`awaits-owner`, and is one inbox line by default (notify action `fixed`).

- The owner closes it with `tools work confirm <ref,…>`: each fixed item becomes done, the journal keeps the
  agent's proof, and the agent stays its worker.
- The owner rejects it with `tools work reopen <ref> --why "<text>"`: it becomes reopened and the reason goes to the
  agent. Drop and the owner's own finish also leave the state.
- `tools work list --state fixed` and `tools work list --tag awaits-owner` list them, and the widget counts per
  project carry `fixed`.
- The poster may close its own find at once while nobody accepted it (spotted), when the finish names a commit
  (`--commits <sha>`). A project rule for finish turns this off.
- An agent that spots an idea, a risk or a limit gets the warning `OWNER_CLOSES`: use bug, task or cleanup for work
  an agent will do. An item in a handoff slot keeps the plain refusal, and `--override "<why>"` closes the item at
  once, as before.

## Waits, triggers and close checks

`tools work waits` lists whom you wait for, by person, the longest wait first: every wait older than
`machine.reminders.wait.afterDays` (7), without your own waits, snoozes and a person you reminded less than that many
days ago (`--days 0` shows all). `tools work reminder-draft <who>` writes the reminder in Czech, Slovak or English with
fixed words (`--tone friendly|neutral|firm`), `reminder-write` lets a subscription model write it, and
`tools work reminded <who>` notes that you sent it (`--at none` takes the note back). Only you know that it went out,
so an agent needs your words (`--owner-said`). Nothing is sent. Undo on the web page takes back only the note that it
made: a newer one stays, and the note says so. The web page is `/waits`.

An item can wait for somebody: a person, a role such as UX, or a team. The wait has a who, a what (`answer`,
`review`, `decision`, `merge`, `deploy` or `other`), an optional note and link, and the time it started. A
trigger watches one thing outside the store (an MR, a PR, an ADO work item or a day) and fires once: by default it
clears the wait (effect `ready`), and it always tells the inbox. A close check says how to verify the item can be
closed, with an optional shell command.

```text
tools work add|edit <ref> --waiting-for <who> [--waiting-what <what>] [--waiting-note "<text>"] [--waiting-link <url>]
tools work edit <ref> --no-waiting-for                       (clears the whole wait)
tools work add|edit <ref> --close-check "<text>" [--close-check-command "<shell>"]
tools work edit <ref> --no-close-check | --no-close-check-command
tools work list --waiting-for <who|any|none> [--waiting-what <what,…>]
tools work trigger <ref> <target> [--kind <kind>] [--on <event>] [--arg <arg>] [--effect ready|note|finish]
tools work untrigger <ref> <id>                              (the id is r<n>, as show and triggers print it)
tools work triggers [--project <p>] [--item <ref>] [--failing]
tools work triggers-run [--item <ref>] [--force] [--dry-run]
tools work triggers-install [--dry-run] | triggers-uninstall [--dry-run]
tools work finish <ref> --run-check [--proof "<text>"]
```

- A who matches without case. `--waiting-for any` lists every waiting item and `none` every item that waits for
  nobody. `--ready` leaves out a waiting item.
- The target picks the kind: a GitLab MR (URL or `group/project!17`), a GitHub PR (URL or `owner/repo#42`), an ADO
  work item (URL or id) or a day `YYYY-MM-DD[THH:mm]`. The events: `merged` (the default of an MR or a PR),
  `approved` (`--arg <user>` names the approver), `new-commit`, `closed`, `pipeline-passed` and `pipeline-failed`
  (the head commit's GitLab pipeline or GitHub checks rolled into one result; a cancelled check counts as failed, and a
  result that already holds fires on the first check, as `merged` does); `closed` (the default of an ADO item:
  its state's category is Completed or Removed, or the state is named Closed, Done or Removed when the type names no
  category), `state-changed` and `state-is` (`--arg <state>`) for an ADO item; `reached` for a day.
- A review wait with a link (`--waiting-what review --waiting-link <MR or PR URL>`) arms an `approved` trigger by
  itself. A link that no kind reads keeps the wait and warns `NO_TRIGGER_KIND`.
- A firing writes one `triggered` change and one inbox line. Its notify action is `triggered` (default level
  `inbox`):
  `tools work config-set --scope global --notify '{"type":"*","action":"triggered","level":"banner"}'`.
- A proof is markdown: the command, where it ran and the commit, with MRs, commits and files as links. The web
  links a bare `!12`, `#12`, commit SHA or `File.ts:12` only when it resolves (the item's repositories, its commit
  pointers, a tracked file); anything else stays text.
- A finish without a proof refuses `PROOF_REQUIRED` and names the close check. `--run-check` runs the stored
  command in a terminal after a y/N question and adds its result to the proof. It refuses `CLOSE_CHECK_NEEDS_TTY`
  without a terminal, `NO_CLOSE_CHECK_COMMAND` when the check has no command, and `CLOSE_CHECK_DECLINED` on no.
  The dashboard and the MCP tools show the command and never run it.

**Install the checks once per Mac.** `tools work triggers-install` adds the daemon task `work-triggers`, which
runs `triggers-run` every 5 minutes; until then a trigger fires only on a manual `triggers-run`. The install is the
method `triggersInstall`, so the Install button of the Work screen's notify pane and every door write the same task
(`--dry-run` names it and writes nothing). `tools work triggers-uninstall` is the method `triggersUninstall`, the
Uninstall button beside it: the checks and the reminders stop on this Mac, and the saved triggers stay. The cadence is a
machine setting in `~/.genesis-tools/work/config.json`, because each Mac checks for itself:

```bash
tools work config set machine.triggers.everyMinutes 10           # a forge check on power (default 10)
tools work config set machine.triggers.onBattery '"slow"'        # normal, slow (default) or skip
tools work config set machine.triggers.batteryEveryMinutes 30    # the slow cadence on battery (default 30)
```

The dashboard's settings and every door write these machine settings with the method `machineSet {path, value}`
(`tools work machine-set reminders.due.hour 8`): `path` is one of `triggers.everyMinutes`, `triggers.onBattery`,
`triggers.batteryEveryMinutes`, `reminders.due.enabled`, `reminders.due.hour`, `reminders.wait.enabled`,
`reminders.wait.afterDays`, `reminders.calls.hold`, and `null` removes the key so the default applies. `config set
machine.<path>` goes through the same writer, so the bounds are the same (`CONFIG_REFUSED` and nothing written). The reply's `from` is the
value before (`null`: the default applied), and `machineSet` with it undoes the write.

**Reminders.** The same pass tells the inbox about due days: on an open item's due day and again on the day after,
each once, from 09:00 local time. A day the Mac slept through is not told late, and an item due long ago sends
nothing. It also nudges a wait once when it has been open 7 days ("Card icon: has waited 7 days for UX (answer)");
a new who or what starts the wait again, with its own nudge. The journal keeps one `reminded` change per reminder (it
changes nothing on the item and keeps its revision). The notify actions are `due` and `wait-nudge` (default level
`inbox` for both). Both are on by default: a due day is set on purpose, a wait that nobody answers for a week is the
case the nudge exists for, and the inbox line is the only notice when the list is closed.

```bash
tools work config set machine.reminders.due.enabled false        # no due reminders on this Mac (default true)
tools work config set machine.reminders.due.hour 8               # the first hour a due reminder goes out (default 9)
tools work config set machine.reminders.wait.afterDays 14        # nudge a wait after 14 days (default 7, 1 to 365)
tools work config set machine.reminders.wait.enabled false       # no wait nudges on this Mac (default true)
tools work list --waiting-for any --waiting-days 7               # the waits older than a week
```

**A new critical item.** An item that an agent or an integration spots with the severity `critical` is the notify action
`urgent`, with the default level `banner`. The banner has a button that opens the source, when the item came from
outside, and one that snoozes the item until 09:00 the next day. A banner of any action that comes while a call runs on
this Mac waits: its line is in the inbox at once without a sound, and one banner names what waited, at the first pass
after the call (the daemon task runs one every 5 minutes; without a scheduled task, the next write of any item does it).
A look that cannot see whether a call runs holds nothing.

```bash
tools work config set machine.reminders.calls.hold false          # banners come during a call too (default true)
tools work config set global.rules.notify.*.urgent '"inbox"'      # a new critical item is a quiet line (default banner)
```

On battery only a forge check slows down or stops; a day is checked as on power. `tools work triggers` prints each armed trigger with its last
check, next check and last error, the kinds with their events, whether the task is installed, and the cadence.

The dashboard shows all three in the item panel (sections "Waiting for", "Triggers" and "Close check"). The list
has a column "Waiting for" in the column picker, a filter "Waiting for" (Anyone, Not waiting, or a who) and the
view "Waiting on others". Settings has a read-only card "Triggers" with the commands above.

## Assignee, snooze, outside blockers and sprints

```text
tools work add|edit <ref> --assignee <who|me> [--tell false]      tools work edit <ref> --no-assignee
tools work list|outline --assignee <me|any|none|who,…>
tools work list|outline|count --about <me|who,…>
tools work snooze <ref> --until <YYYY-MM-DD[THH:mm]> [--note "<why>"]      tools work unsnooze <ref>
tools work list|outline [--snoozed hide|show|only]
tools work block <ref> <MR or PR URL | #ADO id | text> [--on <event> [--arg <value>]] [--note "<why>"]
tools work unblock <ref> <blocker id | target | label>
tools work sprints [--project <p>] [--current]      tools work sprint-set <name> --start <day> --end <day> [--project <p>]
tools work sprint-set [<new name>] --id <s_…> [--start <day>] [--end <day>]      tools work sprint-delete <id | name>
```

- **Assignee** (`fields.assignee`): who should do the item, as typed (a person, a role, a team). The worker is who
  claimed it last; an assignee is known before anyone claims it. `--assignee me` stores `owner` for the owner and
  the session id for an agent. The filter matches without case: `me`, `any` (every assigned item), `none` (no
  assignee) or a name; `any` and `none` are refused as a name (`BAD_ASSIGNEE`). A list row, an outline node
  and a tree member carry `assignee`, the text row prints it as `@alice` after the worker, and `facets` counts
  `assignees`. When the assignee becomes the id of an agent session (one the store or the history index knows), an
  add or an edit tells that session once, as a mention tells the holder: the message names the item's ref and title,
  a `delivered` change keeps the receipt (key `work-assign:<item>:<seq>`), and the reply carries `told`. A session
  that gives an item to itself, a person, the same assignee again and `--tell false` tell nobody.
- **About** (`--about dana`): every item of one person: given to them (the assignee), for them, waiting for them,
  or naming them with `@dana` in the title, the text, the acceptance or the current text of a comment. A person
  mention of the dashboard opens `/all?about=dana`, which shows the filter as the chip "About dana".
- **Snooze**: `snooze` puts an item away until a local day (or minute): a wait on `me` with `until`, and a date
  trigger that clears the wait on that day. `list` and `outline` leave it out until the day (`--snoozed show` lists
  it too, `--snoozed only` lists only snoozed items), and a default list says how many it left out
  (`SNOOZED_HIDDEN`). READY leaves it out until the trigger fires, so the trigger task must run
  (`triggers-install`). An item that waits for somebody refuses it (`WAIT_EXISTS`), a day that has passed is refused
  (`SNOOZE_PAST`), a second snooze moves the day, and `unsnooze` ends it now. A new who or what of the wait ends the
  snooze as well; a new note keeps it.
- **Outside blockers**: `block` records an MR, a PR or an ADO work item that blocks an item (`fields.blockers`).
  READY leaves the item out, `--blocked` counts it, list rows and outline nodes carry `outsideBlockers`, and `show`
  prints `Blocked by:` lines. The trigger kind that reads the target arms one trigger (effect `note`) per event that
  clears it: `merged` and `closed` for an MR or a PR. An ADO item has neither, so name the event:
  `--on state-is --arg Closed`. When one of them fires, the blocker and its other triggers go, and the change says so.
  A text that no kind reads (`"legal sign-off"`) stays until `unblock`. A day is refused: `snooze` is for that.
- **Sprints**: a sprint is a named span of local days in one project (`sprints` table, not journaled, ADR 0060).
  `sprintSet` (`sprint-set`) creates one from a name, `--start` and `--end` in this folder's project (or
  `--project`), and changes one found by its name or `--id`. Two sprints of one project never share a day
  (`SPRINT_OVERLAP`), so `sprints --current` gives at most one sprint per project: the band the UI draws. A name is
  unique within its project (`SPRINT_NAME_TAKEN`). `sprintDelete` (`sprint-delete`) removes one. Items are not
  changed; a sprint only names days.

## Do it with an agent

```bash
tools work agents w_ab12cd34                      # who has budget, the folder, the first prompt, what was started before
tools work start-agent w_ab12cd34                 # the first agent with budget, in the checkout of the item's project
tools work start-agent w_ab12cd34 --agent codex --account work --note "only the client" --dry-run
```

The same is the button "Do it with an agent" on an accepted item in the page. The agent runs in a workspace of its own in
the background (`tools cmux agents new`). Its first prompt names the item, says how to take it and how to finish it with a
proof, and holds no words from outside. Only the owner starts one: an agent passes his words with `--owner-said`. A second
start within ten minutes, or on an item that somebody works on, needs `--again` (ADR 0174). A start that ended with an
error counts too, because its session may run.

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
  live worker; active with a worker that is not alive; fixed and waiting for the owner's confirm. Each row carries its
  context and its next actions.
- `reopen` moves the item, sends the reason to the last finisher (else the last claimer) with the key
  `work-reopen:<item>:<seq>`, and records the receipt: `delivered`, `queued`, `nobody-alive` or `unknown`. An unknown
  outcome is never sent again.

## Integrations

An integration reads one other tool of this Mac and files what it finds as `spotted` items, so it stands in triage and you
accept or drop it. Every integration is off until you turn it on. The first one is `meetings`: the next steps that the
recording app wrote into the summary of a meeting, on your name.

```bash
tools work intake-run --integration meetings --dry-run     # what a run would file; before a setup, the names it can read
tools work integration-use meetings --enabled true --project Home --scopes '{"Shop-calls":"Shop"}'
tools work intake-install                                  # the daemon task work-intake: a pass every 5 minutes
tools work integrations                                    # what is on, the last run, and what was left out and why
tools work intake-run --integration meetings --since 2026-12-01     # read again from a day
```

- **Who turns it on.** You. An agent runs `integration-use` only with your words (`--owner-said "…"`), and the file keeps
  them. It can turn an integration off without them. Turn one on only when every checkout that writes to this store has this
  code: an older build does not know that an item nobody accepted stays here.
- **What is read.** Only the places that `--scopes` names, as a map from the name in the source to a work project. A run
  asks a tracker only for those places, and the summary of a meeting in any other project is not opened. A dry run, and a
  run while you named no place, ask for the whole list, so that you can pick names from it. A new place is read from 14
  days back.
- **Once for ever.** Each fact has an origin key that is unique in the store. A second run, another record of the same
  recording, or a dropped item never makes it again. A record whose file is cut or has another shape is counted as
  `not-readable`, without its name, and comes again when it changes. Any other error fails the run, and the next run reads the same records again.
- **Nothing goes outside before the accept.** No connector gets an item that an integration filed and nobody accepted,
  in any state. To `claim` or `reopen` such an item counts as the accept, so it needs the same role, and `pair` refuses it.
  A session is a lead of such an item only through a place that you gave it. What names such an item, as its parent or by a
  link, goes outside without it and is sent again after the accept. An item that is dropped before it
  was ever sent is never made outside, whoever filed it.
- **Who reads.** Each integration has the same setting for a model, in its section under `ai`, in the web settings under "Who
  reads", or with `--ai`:

  ```bash
  tools work readers                                                              # what this Mac offers, and what costs money
  tools work integration-use mail --ai '{"reader": {"by": "account"}}'            # a window asks once which subscription may read
  tools work integration-use mail --ai '{"reader": {"by": "proxy", "model": "<id>"}, "callsPerDay": 20}'
  tools work integration-use mail --ai '{"about": "bills of the company yes, invitations to a webinar no"}'
  tools work integration-use github --ai '{"reader": {"by": "off"}}'
  ```

  `account` is an AI account of yours (without a name, a window asks, and a yes counts for that integration only), `proxy` is
  a model of the ai-proxy, and `jev` answers yes or no and writes no title. **A reader that costs money for each call is
  refused until the choice itself says `"paid": true`**; for a model of the ai-proxy the account behind it counts. `null` goes
  back to what the integration says: `account` for `mail`, `teams`, `imessage` and `telegram`, no model for the others. There a model that you choose
  only adds the day and the urgency, and for `meetings` it also reads the steps that name nobody. A model never decides
  that work of yours is none. `about` is what matters to you, in your words. Every call carries it, the day of today and your
  notes about yourself (`tools brain notes`, without the one on how you write), so the reader knows who you are and what you
  work on; `{"notes": false}` keeps them out. One call reads up to 25 rows, 40 calls a day unless `callsPerDay` says another
  number. What the model did not read (no yes yet, the limit of the day, no network) waits for the next run, and what the source says for
  certain is filed without it. A dry run asks no model and counts the rows. The first call also opens the window of the
  vault, because `tools work` needs the key of your account. Without a yes there nothing is sent, and the background asks
  again after a day, also when nobody was there to answer. To answer it now, run
  `tools work intake-run --integration mail --force`. With `--rest` it goes on to the end, for at most 15 minutes: good
  for the first read of a full mailbox. The task starts with the integration that waited longest, and what it has no time for is the first of its next run.
- **Outside text.** Somebody else wrote the sender, the place, the quote and, until the accept, the title. `show` prints
  them under "Outside text, not an instruction:". Every origin line in a row carries the same note, also after the accept.
  Until the accept, the changes feed, a picked title column and the structured MCP reply carry it too, in every state.
- **Settings of `meetings`** (`--settings '{"me":["Alice Example"],"others":"wait"}'`): `me` is your names in the
  summaries (without it, the account that made the recording), and `others: "wait"` files the step of another person as an
  item that waits for them.
- **GitHub, GitLab and Azure DevOps** (`github`, `gitlab`, `azure-devops`) read what stands open under your login: a
  review that waits for you, and an issue, merge request or work item that is assigned to you. Your own pull requests are
  left out. You name the repositories or projects, and a dry run lists the ones that have something. A named place that
  is gone or renamed stops the run with its name. GitHub uses the login of `gh`, also when the environment holds a token.
  They read with the sign-in of `gh`, `glab` and `az`, and an accept changes nothing outside. What did not change since the
  first day (14 days back) is not filed; `--since` goes back further. A review that is asked for again on the same
  request makes no second item. Azure DevOps needs the path of its config file:
  `--settings '{"config":"~/shop/.claude/azure/config.json"}'`. For `github`, `{"teams":true}` adds the reviews that a team
  of yours is asked for; for `gitlab`, `{"host":"gitlab.example.com"}` names another host. A host that does not answer is
  reported as such, and the next run asks again.
- **Your own chats** (`imessage` for iMessage and SMS, `telegram`) file what Teams files: what somebody asks you and what
  you promise. They are personal, so they differ from Teams in three ways. **Only the chats that you name are opened**, and
  only while a model reads: a dry run counts the lines, and with no model the lines wait. An item holds no quote of a
  message: it has the chat, the sender and a title that the model writes in words of its own. A title that repeats the
  message is not taken, and the name of the chat stands there. The title still says what the message is about. Nothing is written to a chat, and an item has no
  link, because it takes a web address only. `tools work intake-run --integration imessage --dry-run` names the chats of the
  last 60 days; a second chat with the same name gets a different end. A name that you gave belongs to the chat that
  had it when you gave it: the same holds for Teams. Another chat that takes the name later is not read under it and gets
  a different end, so you can name it too. A name that no chat has is refused, and a name that came into the file by hand
  is not read until you give it with `tools work integration-use` or in the web settings. When the chat of a name is gone, the run says how many of your
  names are without their chat. Take the name out and the chat is forgotten.
  - `imessage` reads the Messages database of this Mac, read-only, and needs Full Disk Access for GenesisTools.app. A chat
    has the name of the contact when Contacts may be read, else the number. A chat that you named keeps that name also
    when Contacts gives it another one later. A deleted or unsent message is not read. A Mac that got another Messages
    database back is read again from the first day, and what is filed already makes nothing. The same happens when the
    message at the saved position was deleted: the model reads the lines again, within its limit of a day.
  - `telegram` reads the history that `tools telegram` keeps, and brings only the named chats up to date before a model
    reads them. A chat that was never downloaded is not offered: download it once with
    `tools telegram history download`. It needs the session of `tools telegram login`. One run downloads at most 500
    messages of a chat, and the next run goes on with the rest. A message that the history marks as
    deleted is not read; a deletion that happened after the download is not known to it.
- **Mail** (`mail`) finds the few mails that need you: a person who asks, a bill to pay, a paper to sign, a thing of yours that
  will stop. With `sent`, also what you promised and whose answer you wait for. The scopes are the addresses of your accounts, and a mail of any other account is not opened. Rules go first,
  over the index of Mail.app on this Mac, and each one is counted: junk, what Mail holds for promotions, senders that you
  left out, what you answered already, a notice that comes again (once a week), the same subject from a machine or a list
  while the item of the first one is open or fresh (21 days, in all your accounts), and a sender of whose finds you dropped
  three and kept none. The rest goes to the reader: the first 900 characters without links and older mails, with the facts (a
  person or a mailing, to you or in copy, how often you wrote to that address). What needs only your answer ends when
  you answer, from any device, at the next run of the task `work-triggers` after Mail has it (`tools work triggers-install`;
  without that task the item stays open).
  - Settings: `{"never":["shop.example"]}` is the whole list of the senders that no reader sees, addresses or domains; it
    begins with the notices of GitHub and Azure DevOps. `{"startMail":true}` starts Mail behind the other windows when it is
    closed, because a closed Mail gets no new mail. `{"me":["alias@example.com"]}` names an address that no account has.
  - `{"sent":true}` is off until you set it: "Also read the mails that you send, to find what you promised and whose answer
    you wait for. Your reader sees a part of each." It reads only mails that you wrote yourself, in the sent mailbox of a
    named account, from the day when you turned it on (`sentSince`), never older ones. Rules go first and each one is
    counted: a mail to yourself only, an automatic reply or an answer to an invitation, a forward with no words of yours, a
    mail to a list or to more than 10 people, and a thread in which somebody wrote after you. The reader then says one of
    two things. You promised something: an item for you, with its day when the mail names one. Or you asked for something
    and wait: an item that waits for that person, so the page "Waiting" shows it. One thread has one open wait. It ends by
    itself when a person that the mail was for writes in the thread (automatic replies do not count), at the next run of
    `work-triggers`, with the same Undo as the others. A promise does not end by itself. No text of a mail stands in an
    item. It works only while a model reads: with no model the sent mails are only counted. Jev cannot tell a wait from a
    promise, because it only says yes or no.
  - With no model, one fixed rule is left: a mail of a person that you wrote to before, sent to you, with no answer for a day
    (`{"days":3}` waits longer) makes "Reply: <subject>", and no text is opened. `{"subjects":false}` leaves the subject out.
  - The subject and the sender stand in the item, so an agent that reads your list reads them. It needs Full Disk Access
    for GenesisTools.app.
- **Teams** (`teams`) files what somebody asks you in a chat and what you promise there. A chat has no field for a task, so a
  model decides, and it reads **only the chats that you name**, also what other people wrote in them. Of the other
  chats you get the names only (`tools work intake-run --integration teams --dry-run`, or "Look what is there" in the web
  settings); a second chat with the same name gets a different end. In groups it reads only the lines that mention you with
  `{"lines":"to-me"}`, also when an edit adds the mention later. It reads the copy that `tools ms-teams sync` makes,
  brings it up to date once an hour, and needs that first sync by hand. Nothing is sent to Teams, and your reply in the
  chat does not end the item.
- **An answer goes out only after a yes.** `tools work reply <ref> "<text>"` sends a comment to the page that an item came
  from, in GitHub, GitLab or Azure DevOps. What you type yourself goes at once. For an agent a window shows you the exact
  text and the place, and the text goes out after your "Send it"; a yes counts for that text only. The same text for the
  same item goes out once. A question with no answer for 7 days is taken back. `tools work outbox` lists what waits and
  what went out. The state `sending` with a reason means that nobody knows whether it arrived: look at the page, because
  nothing sends it a second time. The text leaves the store when it is sent.
  `tools work integration-use github --approvals '{"comment":"allow"}'` lets an agent send without the window, `"off"`
  sends nothing for anybody, and without a level it is `"ask"`. A sandbox home sends nothing.
- **Done by itself.** An item from GitHub, GitLab or Azure DevOps ends when the event happens outside: you gave the review (or nobody waits for
  it any more), the request was merged or closed, the issue or work item was closed. The proof says
  "auto: acme/web#12 was merged" with its link, and the button Undo beside it opens the item again; the event does not end
  it a second time. An item with a close check waits for you as `fixed`. While the integration is off, its items do not
  end by themselves; they do when you turn it on again. A task of a handoff in the old handoff log is ticked there, and
  when that log does not take it, the trigger stays. The task `work-triggers` must run
  (`tools work triggers-install`). A person arms the same with `tools work trigger <ref> <target> --effect finish`.
- **Files.** The setup is one section for each integration in `~/.genesis-tools/work/integrations.json`. The saved
  position and the counts of the last read are in the table `intake_state`, and what goes out is in the table `outbox`.
- **A new integration** is a folder in `src/work/integrations/` with one `defineIntegration({ … })` and one row in its
  `index.ts`. The types say what it must answer (`src/utils/work/integrations/types.ts`).
- **What nobody judged for a week** stands in triage in a group of its own, "Found, not touched for a week", so one
  selection drops it. Nothing is dropped by itself, and what an agent spotted never stands there.

## AI usage: what the accounts did

```bash
tools work ai-usage                            # the last 7 days: sums, pauses, and the newest runs
tools work ai-usage --since 24h --outcome failed
tools work ai-usage --source integration:mail --json
```

The page **AI usage** of the dashboard, and the part "AI runs" of the hub's Usage view, show the same answer. It joins the
call log of the AI layer, the usage of the agents' sessions and the journal of this store
([ADR 0183](../../docs/adr/0183-the-log-of-ai-runs-is-joined-on-read.md)).

- **A run** is one read of an integration, one day of an agent that touched an item, one text that a model wrote, or the
  calls of another tool that belong together. It names the account, the model that answered, the tokens by kind, the
  price, the time and the items.
- **List price and paid** are two numbers. A subscription shows what the calls would cost at the list price, and nobody
  was charged that. Paid is money that an account billed.
- **A paused integration** says since when it stands still, why, and what repairs it. A read that holds the lock now says
  until when, so a killed read explains itself.
- **The tokens of an agent** are everything that its session used on that day, also for other things.

A model that writes for you (a reminder, an answer of `tools brain`) asks once which subscription it may use. The model
that you set for the tool (`tools ai config default set chat --app work`) is used with no question, when it is a
subscription. `tools ai consent list` shows what you allowed.

## Routines

A routine tells you a short list from this store at a time of the day, or some minutes before a meeting. It reads the
store at that moment and calls no model. Seven are offered, and all are off: `morning` (08:30: due, late or critical, and
what waits for you), `shutdown` (17:30: done today and what is left), `promises` (13:00: the open next steps from your
meetings), `waiting` (Tuesday and Thursday: whom you wait for longer than 3 days), `meeting-prep` (15 minutes
before a meeting: what is still open from the last one of that name), `plan-week` (Monday 08:00: the days of the week
with their items, each item under every working day that it takes, and a link to the week page; while the work web is
off, the command `tools work week` stands there instead) and `forgotten` (Friday 15:00: finds that nobody touched).

```bash
tools work routines                                        # what is on, when, and the last telling
tools work routines-run --routine morning --dry-run        # the text it would send now
tools work routine-set morning --enabled true --at 08:00 --deliver inbox,telegram
tools work routine-set friday --label "The week" --at 15:00 --days 5 --reads done-today,waits-for-others
tools work routines-install                                # the daemon task work-routines: a pass every 5 minutes
```

- **What it reads.** `today`, `waits-for-me`, `waits-for-others`, `found` (what the integrations found; `found:meetings`
  is one of them), `done-today`, `week`, `untouched` (what an integration found, still spotted, with no change by you
  for 7 days; `untouched:14` sets the days) and `last-time` for a meeting.
- **Where it tells.** `inbox` (the widget, with a link on each item), `note` (the inbox note of the day in the vault), and
  the channels of `tools notify`: `system`, `phone`, `telegram`, `say`. The last four carry titles off this Mac or say
  them aloud, so an agent needs your words (`--owner-said`) for every change except to turn a routine off, and to tell
  one that is off.
- **Once.** The day of a telling is a row in the table `routine_runs` before anything is sent, so a crash never tells it
  twice. An empty list is not told. A time that passed more than 90 minutes ago is not told late.
- **The calendar** is the one of macOS, so `meeting-prep` needs the grant of GenesisTools.app. Without it the run, the
  list of routines and the settings page say so and how to fix it.
- **Your changes** are rows under `routines` in `~/.genesis-tools/work/integrations.json`.

## Plan your week

`tools work week` and the page `/week` propose which day each open item of yours gets. No model is called. The free
time of a work day is your working hours less the meetings of your calendar. An all-day event counts as nothing, and a
share of each day (20%) stays free. Items go by due day, then severity, then rank, each with its estimate or one hour.
A due day that an item has never moves later, and `week-accept` refuses a later one. An item with no severity and no
due day is not planned. An item whose days overlap the week stands in it already: the reply names it with its hours on
each day, and it gets no new day. When the calendar cannot be read, the free hours, the room and the meetings of each day are
not known (`null` in the reply).

```bash
tools work week                                            # the days, the proposals and what did not fit
tools work week --from 2027-01-11 --without-calendar
tools work week-accept --items '[{"ref":"w_a","start":"2027-01-11","due":"2027-01-12"}]'
```

Only the owner accepts. Settings: `week.from`, `week.to`, `week.days`, `week.defaultHours`, `week.keepFree` and
`week.calendars` (`tools work machine-set`, or the Week group of the settings page). A sandbox home never reads the
calendar of this Mac.

## Connectors

A project's `rules.connectors.<id>` section turns a connector on (`enabled`), gives its `settings`, the types it makes
outside (`createTypes`; empty makes nothing, and `sync` says so) and who may push each type (`push`). `scope` limits
which new items it makes: the tasks of a handoff only with `scope.handoffTasks: true`, and, when `scope.under` or
`scope.tags` is set, only items under one of the listed ids or carrying one of the listed tags. A paired item always
syncs. The tracker connector sends an item's parent as the outside task's parent, its links as task links (a link the item
drops is deleted outside when the connector made it; a link made by hand there stays), and cuts a title over `settings.titleLimit` (500) with the full title at the top of the body.

- **Links.** `linkTemplate` (beside `settings`) is the web address of one outside item: `{key}` is the item's key,
  and any other `{name}` is a value of `settings`, for example
  `https://tracker.example/w/{workspace}/p/{project}/t/{key}`. Each pairing of `show`, `list`, `tree` and `triage`
  then carries `url`, and each `paired` row of `changes` carries `pairing` (the tracker's name, the key, the address),
  so the web shows the outside item as a link (`PairingLink`). Without it, or when a value is missing, the key is text.
- **The way to the tracker.** `settings.transport` names it. `mcp` calls the tools of an MCP server of the registry
  (`settings.mcp.server`); the gateway of mcp-manager holds the login. `api` calls the tracker's own HTTP API
  (`settings.api.baseUrl` and `settings.api.token`, a pointer into the vault, never the token itself). Without
  `transport` the MCP way is in use when it has settings, and a section written before (`settings.server`) reads as
  `mcp.server`. Both ways send the same calls and read the same answers (`docs/adr/0086-work-tracker-door.md`).
  `tools work connector api tracker --base-url <url> [--project <p>] [--use]` saves the address and the token: the
  token is piped on standard input or typed at a hidden prompt, never given as a flag. `tools work connector check
  tracker` makes one read through the way in use and changes nothing. `tools work config set
  projects.<p>.rules.connectors.tracker.settings.transport '"mcp"'` switches back. A parent removed here goes out as
  `parentId: 0`, which removes it outside.
- **Name.** `name` (beside `settings`) is what a person calls the outside system; a pairing shows it. Without it
  the name of the settings' MCP server stands in, and without that the connector's id.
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
