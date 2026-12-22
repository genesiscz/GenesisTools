# sck-coexist: which recorder step ends another app's screen stream?

On 2026-12-16 a running `tools meetings record` ended a Brave (Google Meet) screen share three times, each time
within about 250 ms of a change of the recorder's own screen stream. A meeting recording runs one
`ax-tool capture --mode screen` process per piece, so every piece boundary lists shareable content, starts a stream,
stops it and exits. This runner takes those steps apart and counts which one ends a stream of another app.

It measures. It fixes nothing.

## Files

- `victim.swift`: the stand-in for the other app. It streams the main display with ScreenCaptureKit at 5 fps and
  prints one JSON line per event: `started` (with its responsible process), `frame` (once a second), `stopped`
  (ScreenCaptureKit ended the stream on its own, with the `SCStreamError` code), `ending` and `ended` (the runner
  ended it).
- `aggressor.swift`: one piece-boundary step on its own: `list` (list shareable content, wait 3 s, exit),
  `stop-then-exit` (stream 5 s, stop, wait 5 s, exit), `exit-without-stop` (stream 5 s, exit with the stream open).
- `run.ts`: compiles both programs into the output folder, runs the arms and prints the table.

## Run it

```bash
bun scripts/native/sck-coexist/run.ts --runs 5                 # every arm, 5 interleaved runs each (about 15 min)
bun scripts/native/sck-coexist/run.ts --runs 1 --arms A0,A7    # a quick check
```

Options:

- `--runs <n>`: runs per arm (default 5). The arms interleave: A0, A1, ..., A0, A1, ...
- `--arms <list>`: the arms to run (default all but the opt-in A9, and without A10 on a Mac with one display).
- `--gap <s>`: seconds between runs (default 10).
- `--out <dir>`: the output folder (default `$TMPDIR/sck-coexist/<time>`): `bin/`, `runs.jsonl` (one line per run,
  with every step and every victim event), `summary.json`.
- `--ax-tool <path>`: the ax-tool binary (default `native/ax-tool/.build/release/ax-tool` of this checkout).
- `--victims auto|direct|cmux`: where victims run (default `auto`).
- `--meetings-home <dir>`: the scratch `GENESIS_TOOLS_HOME` that A9 records into; A9 runs only when `--arms` names it.

Do not run it during a call or a recording. Arm A7 ends a stream on purpose, and the ax-tool arms start real
captures. The runner refuses to start, and stops between runs, while another `ax-tool capture` runs.

## The victim must not share the aggressor's responsible process

replayd ends every stream of every process started from one executable path when one of them exits (-3805, see
`native/ax-tool/SnapshotSupport/RecorderExecutable.swift`). A victim with the aggressor's path or responsible
process would measure that known rule, not the question here. So:

- The aggressors (ax-tool and `aggressor`) run through the GenesisTools launcher, as a meeting recording does, and get
  their Screen Recording grant from GenesisTools.app.
- The victim is its own binary in the output folder. With `--victims direct` the runner starts it as a child, which is
  right when you start the runner from Terminal (Terminal is then its responsible process). With `--victims cmux` the
  runner opens a cmux workspace, starts `run.ts host` there, and the host starts each victim on request over a
  loopback socket, so cmux is the responsible process. `auto` picks `cmux` when the runner itself runs under the
  GenesisTools launcher (an agent session), else `direct`.
- Each victim prints its responsible process in `started`; the runner stops when it is the GenesisTools launcher.
- The victim's app (Terminal or cmux) needs the Screen Recording grant. A victim that cannot stream prints `failed`
  and the runner stops.

## Arms

- A0: control, no aggressor (7 s).
- A1: `ax-tool capture --mode screen --duration 5 --frame-source stream --control-stdin` through the launcher, with the
  other flags of a meeting piece (`--active-fps 1 --idle-fps 0.1 --threshold 2 --no-indicator --max-long-side 2880
  --heartbeat-sec 0`).
- A2: the same with `--frame-source screenshot`.
- A3: the same as A1 with `--follow-focus`.
- A4: `aggressor list`.
- A5: `aggressor stop-then-exit` (the stop and the exit 5 s apart).
- A6: `aggressor exit-without-stop`.
- A7: the -3805 control: a second victim from the same path and responsible process streams 5 s and exits.
- A8: the one-stream recorder: A1's flags with `--until-stop`, five rotates 5 s apart through the control channel
  (`{"cmd":"rotate","out":"<dir>"}`), then `{"cmd":"stop"}`. Each closed piece's `piece` event is a step
  (`piece:<n>`), so the time from `rotate-sent:<n>` to it is how long a rotate takes to close its piece.
- A10: A1 on the primary display, with two follow-focus switches sent through the control channel
  (`{"cmd":"switch","displayId":N}`), 1.5 s apart.

- A9: a real meetings recording of this checkout: `./tools meetings record start` (through the app launcher, with the
  checkout's ax-tool) on a new meeting in a scratch `GENESIS_TOOLS_HOME` (`--meetings-home <dir>`), with
  `global.capture.pieceSec` 10, for 6 pieces, then `record stop`. Each piece folder the recording opens
  (`<meeting>/.piece/d<display>-<n>`) is a step (`piece:<n>`). Its rows name every `ax-tool capture` process it saw,
  with its parent and kernel name (the app launcher carries the same command line), and the capture path the recorder
  logged. It refuses to start while the owner's own store records. Prepare the home once: copy
  `~/.genesis-tools/meetings/config.json` to `<home>/.genesis-tools/meetings/`, then run
  `tools meetings config set sources.wisprflow.autoRecord.enabled false` and `tools say --app claude --mute --save`
  with `GENESIS_TOOLS_HOME=<home>`. After the last run, `ps -AwwE -o pid,command | rg 'GENESIS_TOOLS_HOME=<home>'`
  lists what is left of it.

Add an arm as one entry in `ARMS` in `run.ts`.

## How a run is counted

A run starts a victim, waits for `started` and 3 s of frames, runs the arm, watches 3 s more, then ends the victim.
Every aggressor step is logged with its time: `spawn`, `listed`, `started`, `stream-up` (ax-tool's first
`state: recording`), `stopping`, `stopped-own`, `display-switch`, `exit`. The victim counts as killed when it
printed `stopped`. The table names the latest step at most 2 s before the stop (an exit may be up to 300 ms after it,
since the runner sees an exit late).

A run whose arm did not finish its step (a failed or late child, a missing rotate, switch or piece) and whose victim
survived is printed as `INVALID`. It counts under `INVALID`, not under `RUNS`.

## Results

2026-12-17 04:04 to 04:19, macOS 27.2 (26B123), ax-tool sha256 `e61b6a23d99cfff3` (the binary pinned by the meeting
recording of 2026-12-16), victims in cmux, `--runs 5 --gap 10`, 40 runs in 894 s:

```text
ARM  WHAT                                            RUNS  KILLED  FOLLOWED STEP  CODES    LAG MS
───  ──────────────────────────────────────────────  ────  ──────  ─────────────  ───────  ────────
A0   control: no aggressor                           5     0       -              -        -
A1   ax-tool capture, stream                         5     0       -              -        -
A2   ax-tool capture, screenshot                     5     0       -              -        -
A3   ax-tool capture, stream, follow-focus           5     0       -              -        -
A4   list shareable content, wait 3 s, exit          5     0       -              -        -
A5   stream, stop, wait 5 s, exit                    5     0       -              -        -
A6   stream, exit without stop                       5     0       -              -        -
A7   -3805 control: a twin victim (same path) exits  5     5       exit 5         -3805 5  121..129
```

A10, 04:21 to 04:25, `--runs 5 --arms A0,A10` (A0 0 of 5):

```text
A10  ax-tool capture, 2 display switches mid-piece  5     0       -              -      -
```

What this shows:

- The -3805 rule still holds on macOS 27.2: a second process from the same path ends the first one's stream 121 to
  129 ms after it exits, 5 of 5.
- No single step of an ax-tool piece boundary (listing, stream start, stop, exit, a follow-focus switch, screenshot
  frames) ended the stream of a victim with another path and another responsible app, 0 of 5 for each arm.
- One more probe, not part of the runner: a scratch Brave instance shared the screen through `getDisplayMedia`
  (source picked by `--auto-select-desktop-capture-source`, no picker) and kept its stream through one ax-tool piece.

So the 2026-12-16 kill needs something these victims do not have. Candidates: a share the user picked in Meet (the
picker path), the camera and the microphone in use, the meetings sound recorder running beside the screen pieces.
The ControlCenter attribution log of 2026-12-16 still ties each kill to a change of ax-tool's own stream: Brave's
`scr:` token went away 212 to 247 ms after ax-tool's `scr:gt-tools` token went away (twice) or came (once).

### A8: one stream across pieces (`--until-stop`)

2026-12-17 04:53 to 04:58, macOS 27.2 (26B123), ax-tool built from this branch at `458462e614`, victims in cmux,
five calls of `--runs 1 --arms A0,A8 --gap 10` (each under 170 s), 10 runs:

```text
ARM  WHAT                                             RUNS  KILLED  FOLLOWED STEP  CODES  LAG MS
───  ───────────────────────────────────────────────  ────  ──────  ─────────────  ─────  ──────
A0   control: no aggressor                            5     0       -              -      -
A8   ax-tool --until-stop, 5 rotates 5 s apart, stop  5     0       -              -      -
```

- Every A8 run closed 5 pieces with 5 `piece` events and exited 0 after its stop. A rotate closed its piece 97 to
  151 ms after the runner sent it (median 108 ms, 25 rotates), as the runner sees it through the pipes.
- Like every arm above, A8 kills no victim. So this table cannot tell the fix from the old path: the victim survives
  both. What A8 shows is that a boundary no longer stops, starts or lists a stream, and no process exits there.
- Before 05:00 the runner read every ax-tool exit as not ok (`parseRow` drops a line without `event`, and the result
  has none). One more A8 run after the fix (05:00) records `{"event":"exit","code":0,"ok":true}`.

### A9: a real meetings recording keeps one stream (`tools meetings record`)

2026-12-17 05:40 to 05:49, macOS 27.2 (26B123), this branch (ax-tool built from the Swift sources of `458462e614`),
victims in cmux, a scratch `GENESIS_TOOLS_HOME` with the owner's meetings config and Wispr auto-record off. Five calls
of `--runs 1 --arms A0,A9 --gap 10 --meetings-home <home>`, 96 to 109 s each:

```text
ARM  WHAT                                           RUNS  KILLED  FOLLOWED STEP  CODES  LAG MS
───  ─────────────────────────────────────────────  ────  ──────  ─────────────  ─────  ──────
A0   control: no aggressor                          5     0       -              -      -
A9   tools meetings record, 6 pieces of 10 s, stop  5     0       -              -      -
```

- In every A9 run `record start` and `record stop` exited 0, and the recorder logged "one capture process per display
  for the whole recording (ax-tool --until-stop)". One `ax-tool capture --until-stop` process (under its GenesisTools
  launcher) recorded all pieces. The piece folders opened 9.8 to 10.7 s apart; 2 runs saw a 7th open just before the
  stop. Each recording kept 7 or 8 frames. The victim's stream never stopped and had no second without a frame.
- The recordings also ran their continuous sound (`ax-tool audio-record --sources mic,system`, from the owner's config).
- In one run the sampler also caught the short `ax-tool` flag read (under a `perl` deadline wrapper, no
  `--until-stop`) before the capture started. It opens no stream.
- Two A9 runs before these (A9 alone, 05:36 and 05:39) were alive too. The first one rebuilt ax-tool for the scratch
  home (30 s).
- The victim of this runner survives the old one-process-per-piece path too (P1), so the table alone does not prove
  the incident fixed. It shows that a real recording keeps one process and one stream for its whole length, so no piece
  boundary stops, starts or lists a stream. The owner's own check is a Meet share during a recorded meeting.
