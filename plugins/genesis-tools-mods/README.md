# genesis-tools-mods

Claude Code mods for GenesisTools. A mod changes what a Claude Code session draws or does: a band above the prompt,
a sidebar, a rewrite of a tool row, a timer, a refusal of a tool call. Each mod is switched and tuned in the `mods`
section of the GenesisTools hooks file (`~/.genesis-tools/agents/hooks.json`), which the plugin reads itself, so a
change needs no reinstall. The `tools agents` CLI writes that file.

The mod API is early access in Claude Code (2.1.287 and later), so a release can change it; a mod then draws
nothing and the session works as before.

## Install and switch

```bash
# Install from this repository's marketplace (user scope by default)
tools agents hooks mods install --write

# What is installed and what each mod is set to
tools agents hooks mods status

# Turn mods on or off by name, or all of them
tools agents hooks mods enable git agentsBand --write
tools agents hooks mods disable all --write

# Change one setting, and see a setting with its named values
tools agents hooks config set mods.cacheBand.warnMinutes 15 --write
tools agents hooks config describe mods.resumeGuard.minTokens

# Load the mods from this checkout in every new session, and reload them on each save
tools agents hooks mods watch --write
```

Every mod but the full diff, the idle compaction and the 🔧 view chip starts off. A session that was running at the install needs
`/reload-plugins` once. A session that loads this folder through `CLAUDE_CODE_PLUGIN_DIRS` (what `mods watch`
writes) reloads the mods by itself when a file here is saved. Each mod appends what it did to
`~/.genesis-tools/agents/mods-log/<mod>.jsonl`.

The full reference of every mod is the "The Claude Code mods" section of [the agents README](../../src/agents/README.md).

## The mods

- `diff` (on): the whole diff of a Bash call whose diff-hook message was cut, under the call's row. A diff past
  `mods.diff.foldAfterLines` lines (20), Claude Code's own Write and Edit diffs included, draws its first lines and `show all`.
- `codemode`: rows of a code-mode (REPL) script's calls. A script of 5 calls or more (`foldAt`) draws one summary row,
  `⏺ script <description> · 12 calls: Read 9, Bash 3 · 2 failed · 9 probes (2 missing: src/a.ts, src/b.ts) [show]`, and
  hides its other rows; a failed call stays visible, a probe that found no file does not. `show` lists every call under the same summary, one line each
  with its whole path (`⎿ Read(src/a.ts) exists? ✗`, a run of one call as `×n`), and `hide` folds it again. A Write, an
  Edit, an Agent or a question always draws as its own row and splits the fold (`breaks`): the summary above it counts
  the calls before it, and the calls after it fold apart. Edits of one file one after another (`edit(path, [...])`) are one row with the whole
  run's diff and `· 7 edits`: one diff from the file before the first edit to the file after the last one, so a line shows once and not once per step. A group line of a script's calls ("Read 1 file") unfolds into the calls' rows, and those rows still fold. A shown row of a call that
  did not fail is one line, `Read(<path>)`, with no result under it (`results line`). A click on the mod's own row of a
  call, or on its line in the `show` list, opens its result under it (`openResult click`): its first 100 lines (`resultLines`) with a `more lines` button for
  the rest, and for an output Claude Code saved to a file a `whole output` button that reads the file; the terminal
  inverts the row under the pointer, and `▸ 12 lines` after the call says what a click opens. Paths are never cut. A `file().text()` (a one-line Read, then
  the Read) counts as one read. A one-line Read that a script uses to check a file draws as
  `Read(src/a.ts) exists? ✓` with no result, paths are relative to the session folder, and the 4th identical call of a
  script (`repeatAt`) is marked `×4` on its own row (an earlier row never changes). `[ask]` goes on a script's first
  row only and quotes the whole script. A shown call that is not a write draws as the mod's own `Tool(<what>)` line
  (`rows label`), because Claude Code draws a script's SendMessage, Skill or TaskStop as nothing. A script draws a header,
  `⏺ script <description> [hide code]` with its code under it, above its earliest row or group line (`code open`;
  `button` keeps the code closed until pressed). A Write cuts its script in two: the part after it reads `script continued`
  and opens the same code at its own row. The mod colours the code itself (`codeColors mod`), so a template literal or a block comment keeps its colour on each of its lines. A script's calls draw with a hollow dot, `◦ Read(...)`, because their
  output stays in the script unless it returns it; a call of the model draws `⏺ Read(...)` and enters the context (`mark dot`). A script that threw draws one red line. The spinner names the running script.
  After 3 missing probes a loop gets one note that suggests one Glob instead (`hint once`). `writes line` draws a
  script's Write as one line, `Wrote 12 lines to <path>`, with no preview. Each step is a `tools metrics` event,
  `agent-context / codemode.intervention` (dims `kind` hint, probe, fold or repeat, `tool`, `detail`, `hinted`; a
  hint's value is its length in characters): `tools metrics query agent-context codemode.intervention --group-by kind`.
  Off by default. Settings and defaults: `enabled` false, `side` first (all, none), `probes` line (full), `paths`
  relative (absolute), `fold` auto (always, never), `foldAt` 5, `repeatAt` 4 (0 off), `spinner` true, `hint` once (off),
  `errors` line (full), `writes` full (line), `breaks` shown (writes: only Write and Edit, none), `results` line (full), `openResult` click (off), `resultLines` 100 (1 to 10,000), `rows` label (engine), `code` open (button, summary), `codeLines` 5 (a `more lines` button shows the rest), `codeWrap` cut (wrap: long lines continue on rows under them), `codeColors` mod (engine: Claude Code's highlighter, which loses a token's colour after its first line), `mark` dot (none). `mods.diff.scriptWrites` (until 2026-12-07) is read as `mods.codemode.writes`.
- `idleCompact` (on): compacts an idle session 56 minutes after its last turn, before the 1-hour prompt cache expires.
- `agentModel`: a subagent's model in front of its description on its rows (in auto mode only on the agents panel row
  and the finished line, because auto mode's classifier refuses an Agent call whose streamed input a hook changed).
- `agentRow`: the agents panel under the prompt names each subagent's model and effort beside its type.
- `decisions`: the Decisions sidebar (`/decisions`) with every `❓ DECISION` of the session.
- `inbox`: the Inbox sidebar (`/mod-inbox`) with what the session put in the GenesisTools inbox.
- `links`: paths, commits and repeated decisions in the main loop's reply become links as it streams.
- `git`: a band row per checkout with branch, unpushed commits, changed files and PRs with CI (`/mod-git`).
- `askRow`: `[ask]` beside a finished tool row quotes the row into the prompt.
- `toolTime` (`ago` on): the local time each tool call started (`14:03:27 (5m ago)`) under `[ask]`, or in its place
  while `[ask]` is off. The time is session state per `tool_use_id`, noted as the call starts, so it survives a reload
  of the mod; rows from before the mod ran (a resumed session) show none. `ago` counts wall-clock minutes, so every
  row changes at the same minute and the one live clock redraws once a minute.
- `live` (`seconds` `last-minute`): live times on the band count in seconds only under a minute (`4m`, then
  `42s`); `always` counts every second. Each change of a drawn time redraws every row of the transcript.
- `spinner`: the spinner line names the running tool, its time and the working subagents.
- Render timing: every row and band render adds its time per phase to `mods.render` in the metrics spool, summed per
  1 minute window (`kind` `window`, one append a minute), with the 20 slowest renders over 50 ms as their own events (`kind` `slow`) and each redraw counted
  under `component` `redraw` by the feature that asked for it (`render-profile.ts`).
- `cacheBand`: the prompt cache countdown of this session and of the others close to expiry.
- `tmpUsage`: what the session keeps on disk and the free disk (`/mod-tmp`).
- `polls` (`idleMinutes` 30): once a session did nothing for so long, the timers of the git band and the `/tmp` row run
  every 30 minutes instead of every 3 and 5, and at once when it works again. 0 never slows them down.
- `agentsBand`: one band row per working subagent with model, age, idle time and tool calls (`/mod-agents`).
- `hooks` and `hooksDedupe`: a band chip that counts what the hooks hand the model (`/mod-hooks`), and a dedupe of
  repeated blocks. With `mods.hooks.metrics` each injection is also a `tools metrics` event, `agent-context /
  hook.injection`, with the dims `session`, `agent`, `agentType`, `event`, `source`, `rule`, `dropped`, `model`
  (the model of the loop it went to, null while unknown) and `delivery` (`full` for an area rule's text, `pointer`
  for an `Area rules (pointer): ...` line, null for other sources):
  `tools metrics query agent-context hook.injection --group-by source,delivery,model --agg count,sum`.
- `stall`: a band row with `continue` when a reply ends on what it was about to do and nothing can wake the session.
- `resumeGuard`: refuses once a SendMessage that would resume an agent whose prompt cache went cold while it holds a
  large context. See below.
- `view` (on): a 🔧 chip at the right end of the band's first row opens the View sidebar (`/mod-view`). It holds one
  switch per thing the mods can show or hide in the transcript (script rows, their code and results, the calls Claude
  Code draws as nothing, grouped calls, agent messages, diffs, `[ask]` and times, the hook chip). A press runs
  `tools agents hooks config set mods.<key> <value> --write`, so the switch holds in every session, and redraws. Each
  row ends with `⏺` when the model read what the switch shows, or `◦` when only you see it. Under the switches, the
  sidebar lists what Claude Code hides that no mod can draw (thinking, reminders, the text behind a reply summary).
  Settings: `enabled` true (the chip), `groups` fold (`unfold`: every "Read 3 files" line draws its calls as rows,
  as ctrl+o does), `messages` head (a message another agent, teammate or session sent draws its first 20 lines
  instead of Claude Code's one line; `line` keeps Claude Code's line, `full` draws all of it), `injected` true (a
  `+ctx 43` chip and the Context sidebar, `/mod-context`: every reminder, attachment and hook context the engine stored
  for the model with no row on screen, by kind with a token estimate, each opening to its text; a row no request carries
  is left out), `thinking` head (the main loop's thinking as a row of the mod's own after its block, first 6 lines;
  `full` or `hidden`; a reply that comes while it is `hidden` gets no row, so a later switch shows the thinking of
  the replies after it), `sendRow` label (a SendMessage the model calls itself draws `⏺ SendMessage(<to>)` and the
  message's first line; `engine` keeps Claude Code's row). The ledger and the thinking text live in the session's
  process: after a reload of the mods the ledger starts empty and an earlier thinking row draws nothing.
## The resume guard (`mods.resumeGuard`)

### What it does

An agent of a session (a subagent, a teammate) writes its own prompt cache, and that cache lives 5 minutes after the
agent's last call. A SendMessage to an agent that has been idle for longer makes it write its whole context to the
cache again, at the cache-write price, and then carry that context on every later call. When the follow-up needs
little of what the agent knows, a fresh agent with a short brief is cheaper.

With the mod on, a SendMessage is refused once when all of these hold:

- the recipient is an agent of this session (by its name, its id, or a teammate's name in its team);
- the message is plain text (a shutdown or plan-approval answer and a pure `notify_when_idle` subscription pass);
- the agent is not running or pending (a running agent's cache is warm);
- it has been idle for `idleSeconds` or more, or the session lost its prompt cache after the agent's last call (below);
- its context at its last call (input, cache read, cache write and output) is `minTokens` or more;
- it is no teammate, or `teammates` is on.

The model reads the refusal as the tool's error. It names the idle time and the context size, and gives two ways on:
send the same message again (it then goes through), or start a new agent and put what it needs in the brief. The
same send passes until the agent has run again; after that a cold send is refused once more. A message to another
Claude session, to `main`, or to a name no agent of the session has is never refused.

The idle time is the age of the agent's cache: the time since its last model request that a response with usage
answered (the plugin's agent clock). A tool call that ended later, a turn end or a usage-limit stop does not make the
cache younger: on 2026-11-11 an agent whose last call was 22 minutes old read as idle for 39 s, because its turn
ended on a limit stop. After a reload of the mods the clock is empty, and the idle time comes from the time of the last
usage row in the end of the agent's transcript, else the clock's last activity of the agent, else the age of the
transcript file.

A session can lose its whole prompt cache at once, and then a short idle time says nothing. Measured over 30 days
to 2026-11-30: 26 messages the guard passed as warm (all under 5 minutes) read nothing from the cache, and the API
named the reason `previous_message_not_found` in 22 of them. In 18 the main loop's own first request after a
usage-limit stop and a switch to another account had just read nothing either. So when a request of the main loop,
sent less than 5 minutes after its previous one, reads 10% or less of the previous context from the cache, the guard
notes that the session lost its cache then (a `cache-lost` line in the mod log), and a message to a large agent whose
last call came before that time is refused once (reason `cache-lost`), with a text that says why. A `/model` switch
of the main loop alone looks the same and costs one extra send. The rest are not predictable from the plugin: 3
misses where Claude Code rebuilt the agent's messages (`messages_changed`), one after an effort change, two without
a reason.
The context size comes from the usage of the agent's last model response, or from the last usage in the end of its
transcript (`<project>/<session>/subagents/agent-<id>.jsonl`, or a workflow agent's file one folder further down).
When either stays unknown, the message goes through and the mod log says why.

Every decision goes to `~/.genesis-tools/agents/mods-log/resume-guard.jsonl`: the reason, the agent, its idle
seconds, its context and where each came from. Each decision on a known size is also a `tools metrics` event,
project `agent-context`, metric `agent.resume`, value the context in tokens, with the dims `session`, `agent`,
`agentType`, `kind` (`subagent` or `teammate`), `idleSeconds` (`<5m`, `5-15m`, `15-60m`, `60m+`), `outcome`
(`refused`, `resent`, `passed-warm`, `passed-small`), `model` (the agent's model, null while unknown), `name`
(when the agent has one), `attempt` and `by`. `attempt` is `first`, or `after-refusal` for a send to an agent the
guard refused and that has not run since. `by`, set on an `after-refusal` send only, says who decided it: `user`
when the person wrote a message in the session since the refusal (the model resends because it was told to), else
`model` (it judged on its own that the follow-up needs the agent's context). A message counts as the person's when
its role is `user` and it does not start with `<` or `[` (task notifications, system reminders, command output,
interrupt notes) or with the links mod's note. Events from before 2026-12-01 have neither dim. Its context holds the
exact numbers: `{ idleSeconds, contextTokens, thresholds: { idleSeconds, minTokens }, reason }`, plus
`refusedSecondsBefore` on a send after a refusal and `cacheLostSecondsBefore` once the session lost its cache. A refusal after a reload of the mods counts too, with the idle time and the size the
transcript gave.

```bash
tools metrics query agent-context agent.resume --group-by outcome,idleSeconds --agg count,sum
tools metrics query agent-context agent.resume --group-by outcome,attempt,by --agg count,sum
```

A message that goes through (`resent`, `passed-warm`, `passed-small`) is remembered until the agent's next model
response, and that response's usage is one `agent-context / agent.resume.result` event: value the cache-write tokens
(the context written again), dims `session`, `agent`, `agentType`, `kind`, `model` (the model that answered),
`idleSeconds`, `decision` (the outcome that let it through), `attempt`, `by` and `cache`: `hit` when the cache read is 90% or more of
the context before the pause, `miss` at 10% or less, `partial` between (the rule of the session-analyzer's
`agent-resumes.ts`). Its context is `{ idleSeconds, contextBefore, input, cacheRead, cacheWrite, output }`. One
result per passed message: a later response records nothing. A compaction of the agent forgets its remembered size,
so a refusal after it never names the size from before.

```bash
tools metrics query agent-context agent.resume.result --group-by decision,cache --agg count,sum
```

### Settings

```bash
tools agents hooks mods enable resumeGuard --write
tools agents hooks config describe mods.resumeGuard.idleSeconds
tools agents hooks config set mods.resumeGuard.minTokens recommended --write
tools agents hooks config set mods.resumeGuard.teammates false --write
```

| Key | Default | Takes |
|---|---|---|
| `mods.resumeGuard.enabled` | `false` | `true` or `false` |
| `mods.resumeGuard.idleSeconds` | `295` | a whole number from 60 to 3600, or a name below |
| `mods.resumeGuard.minTokens` | `150000` | a whole number from 20000 to 2000000, or a name below |
| `mods.resumeGuard.teammates` | `true` | `true` or `false` |

A stored value of the wrong kind, or outside the range, reads as the default.

Named values of `idleSeconds`:

- `295` **recommended**: 5 s before the measured edge. Pauses of 4:45 to 5:00 hit the cache in 10 of 11 cases;
  pauses of 5:00 to 5:15 hit in 3 of 15.
- `300` **exact**: the lifetime Anthropic sells. Use it when you measure idle time from the request start.
- `330` **sure-miss**: refuses only when the miss is near certain (hit share above 5:30 is 6 of 30, above 6:00 it is
  0 of 10). Fewer wrong refusals, a few missed ones.
- `270` **early**: refuses from 4:30. Pick it only when a send usually reaches the agent many seconds late; pauses of
  4:30 to 4:45 still hit in 7 of 8 cases, so most of these refusals are wrong.

Named values of `minTokens`:

- `150000` **recommended**: from here a fresh agent is cheaper when the follow-up needs half of the old context or
  less (break-even 132k for a 66k fresh start). It covers 98% of the rewrite cost (653 of 764 cold resumes in 75 days).
- `100000` **lean-agents**: for sessions that start lean agents (about 28k); break-even there is 56k at half the
  context needed, 112k at three quarters.
- `200000` **fewer-refusals**: break-even when the follow-up needs two thirds of the context. Covers 93% of the cost
  with 15% fewer refusals.
- `300000` **only-large**: the rule in the user's own instructions ("never revive an agent idle for more than 5
  minutes that holds more than 300k"). Break-even at three quarters of the context needed. Covers 75% of the cost
  with 45% fewer refusals.

### The numbers (measured on 2026-11-11)

Source: the session-analyzer skill's `agent-resumes.ts` over every Claude Code session of 75 days on one Mac (2,727
sessions; subagent and teammate loops), at the list prices of Opus 5.5 ($5 per million tokens of 5-minute cache
write, $0.20 per million of cache read). The full measurement is the skill's `references/claude-ttl.md`.

The cache edge for subagents, in 15 s steps of the pause before the resume (hit / not hit):

| Pause | Hit | Not hit |
|---|---|---|
| 4:00 | 7 | 1 |
| 4:15 | 6 | 0 |
| 4:30 | 7 | 1 |
| 4:45 | 10 | 1 |
| 5:00 | 3 | 12 |
| 5:15 | 0 | 4 |
| 5:30 | 3 | 9 |
| 5:45 | 3 | 5 |
| 6:00 | 0 | 5 |
| 6:15 | 0 | 5 |

Resumes after 4:55 or more: 764, and 687 of them did not hit the cache. Context at the resume: p10 135k, p25 194k,
median 283k, p75 448k, p90 581k. Idle time: median 19 min, p90 100 min. The follow-up after the resume: median 13
model calls (p25 5, p75 30, p90 62).

By context band: the count, the median rewrite, the median cost of the whole follow-up, the rewrite as a share of the
follow-up, and the sum of the rewrites.

| Context | n | Rewrite | Follow-up | Share | Sum |
|---|---|---|---|---|---|
| 50k to 100k | 30 | $0.09 | $0.42 | 13% | $4 |
| 100k to 150k | 79 | $0.28 | $0.49 | 14% | $22 |
| 150k to 200k | 95 | $0.77 | $1.76 | 23% | $58 |
| 200k to 300k | 199 | $1.16 | $2.54 | 30% | $201 |
| 300k to 500k | 214 | $1.91 | $4.38 | 34% | $394 |
| above 500k | 145 | $2.91 | $6.15 | 40% | $443 |

A cold resume against a fresh agent that rebuilds what it needs. The saving of the fresh agent is
`(C - S - rho × C) × (write + read × (N - 1))`, with `C` the old context, `S` the fresh agent's start (66k measured
for general-purpose, about 28k for a lean type), `rho` the share of the old context the follow-up needs, and `N` the
follow-up calls (13). The break-even context is `C = S / (1 - rho)`: for `S` = 66k it is 66k (needs nothing), 88k (a
quarter), 132k (half), 200k (two thirds) and 264k (three quarters). A follow-up that needs all of the old context is
always cheaper as a resume (by $0.49 at `S` = 66k), whatever the size.

The saving in dollars for `S` = 66k and `N` = 13, by the share of the context the follow-up needs:

| C | 0 | 25% | 50% | 75% | 100% |
|---|---|---|---|---|---|
| 100k | 0.25 | 0.07 | -0.12 | -0.30 | -0.49 |
| 150k | 0.62 | 0.34 | 0.07 | -0.21 | -0.49 |
| 200k | 0.99 | 0.62 | 0.25 | -0.12 | -0.49 |
| 300k | 1.73 | 1.18 | 0.62 | 0.07 | -0.49 |
| 400k | 2.47 | 1.73 | 0.99 | 0.25 | -0.49 |
| 600k | 3.95 | 2.84 | 1.73 | 0.62 | -0.49 |

One refusal costs one more main-loop call: about $0.08 at a 400k main context. So the guard pays for itself when one
refusal in about eight (at 150k to 200k) leads to a fresh agent in place of a resume that needed half of the context
or less.

What each minimum would have refused in the 75 days (count, rewrite at list price):

| `minTokens` | Refused | Rewrite |
|---|---|---|
| 0 | 764 | $1,122 |
| 100k | 732 | $1,117 |
| 150k | 653 | $1,096 |
| 200k | 558 | $1,038 |
| 300k | 359 | $837 |

In the last 14 days at 150k: 143 resumes, $165.

Limits: tokens and dollars are list prices, while the accounts are subscriptions. "Needs half of the context" is a
judgment the model makes at the refusal; the guard cannot measure it. The edge is exact to about the length of one
call. The teammate data ends on 2026-09-30.

### Measure again

The session-analyzer skill (GenesisClaude) prints the same report from the sessions on this Mac:

```bash
bun scripts/agent-resumes.ts --since 75d --cold
bun scripts/agent-resumes.ts --since 75d --cold --idle-seconds 330 --fresh-start 28000
```

Run it from the skill's folder. `--idle-seconds` is the cold edge, `--fresh-start` what a fresh agent holds at its
first call, `--price-model` the model the comparison is priced for. Update the numbers above with their date when
they move.

## Tests

```bash
claude plugin test plugins/genesis-tools-mods
```

The CLI side (settings, defaults, the reader the plugin shares) is tested with
`bun scripts/test.ts src/agents/lib/hooks`.
