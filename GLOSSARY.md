# Glossary

Domain terms that name modules and seams in GenesisTools. One meaning per word; the code, the plans and the reviews use
these names.

## Tools, doors and the app

- **Door**: one surface through which a caller reaches a tool's core in `src/<tool>/lib/`: a CLI command
  (`commands/`), an HTTP route (`lib/server/routes/`) or an MCP tool. A door parses input, calls the core and renders
  the result; it holds no behaviour the other doors lack. The ai-proxy's chat, responses and messages endpoints are its
  three model doors, and `serveModelDoor` (`src/ai-proxy/lib/request-lifecycle.ts`) runs the steps they share.
- **Registrar table**: a tool's list of command trees (`LazyRegistrar[]`, `src/utils/cli/lazy-registrars.ts`), passed
  to `runTool` as `registrars`. A run imports only the tree its command names.
- **Tool group**: the tools of one GenesisTools tool that the `genesis-tools` MCP server mounts. It is one row in
  `TOOL_GROUPS` (`src/genesis-tools-mcp/lib/groups.ts`) plus the tool's `src/<tool>/mcp/genesis-tools.ts`, which
  exports `toolGroup()`; the row loads that module only when a capability list exposes the group.
- **Part**: one optional library of GenesisTools.app under `Sources/Parts/` (hub, widget, meetings, recorder, ...). A
  build links some parts; a part never imports another part (`.claude/rules/macos-app-parts.md`).
- **Face**: what the app shows when it starts with a face flag (`--hub`, `--recorder`, `--meetings`, ...). A part serves
  each face (`partForFace`). `ensureFaceReady` (`src/macos/lib/permissions/part-readiness.ts`) builds or refuses a
  missing or stale part before a tool opens its face.

## Recorder and editor

- **Recording**: one capture in the recordings library (`<genesis-tools root>/recordings/library/<id>/`), or a meeting's
  frames folder. It holds the movie or frames, `recording.json` and, once edited, `edit.json`.
- **Edit project**: the JSON document in `edit.json` that says how a recording plays: clips, zooms, texts, shapes, hidden
  parts, effect lanes, audio, camera, export settings. Its schema is `editProjectSchema` in
  `src/utils/recording-editor/project.ts`.
- **Edit op**: one typed change to an edit project (`split`, `zoom`, `range`, ...), the `EditOp` union in the same file,
  applied by `applyOp`.
- **Edit session**: the one owner of an edit project, and the one place of its undo rules. The recorder service keeps a
  resident one while a client (a window) holds the edit open; every other undo, redo or collapse opens a short-lived one
  (`withEditSession`) that loads the file, saves and closes. It applies ops in memory, checks the revision on disk
  before it writes, saves after a short delay, keeps the undo stack and runs gestures.
- **Gesture**: a continuous change (a drag) made of `begin`, any number of `preview`s that change only a draft, and
  `commit` (one undo step) or `cancel`.
- **Recorder service**: the one resident TypeScript process (`tools recorder serve`) that every recorder client talks to
  over one JSON-RPC 2.0 Unix socket, in both directions.
- **Recorder host**: the side that can draw: the Swift app's recorder part. It connects to the recorder service and
  answers window, render and camera requests. In TypeScript, `RecorderHost` is the seam, with the connected app and the
  headless app face as its two adapters.
- **Live recording**: a recording while its capture runs. Its own process owns the capture and serves a per-recording
  control socket (`RecorderControl`). While a recorder service runs, the process also joins it as a `recording`
  connection, so clients reach it through the service (`recordings.live`, `recording.call`); it rejoins a service that
  restarts and keeps its own socket the whole time.
- **Recorder face**: the recorder part of GenesisTools.app, started with `--recorder`: the menu bar item, the editor and
  library windows, and the headless render modes.
- **Control bar**: the floating panel where the user sets up a take, starts it and controls it while it records.
  The widget's short recorder and the full recorder use the same bar.
- **Engine adapter**: the control bar's connection to one recorder. It reports which targets and live changes that
  recorder supports, carries the user's commands and returns the state of the take.
- **Sound lane**: one source in an edit's sound mix, such as the microphone, system sound or a voiceover. Each lane
  has its own mute and volume for the whole edit.
- **Layer stack**: the bottom-to-top drawing order of the recorded camera and the image or video layers over the
  screen picture. The top layer covers lower ones where they overlap.

## Meetings

- **Moment**: a bounded span of a meeting's audio, with its asked spot, the pads before and after it
  (`playback.listen.padBeforeSec`, `padAfterSec`) and the tone just before the spot. Any target has one: an item or a question, a time, a range, words picked in the transcript, one speaker's
  turn. The Moment engine (`src/meetings/lib/moment.ts`) computes it and cuts it to a WAV; it never plays sound. The
  terminal `listen`, `listen --clip-out`, `tools meetings play` and the Meetings window all ask it, so the span, pad,
  spot and tone policy lives in one place. A Moment also names the screen frame on each display at its spot when the
  screen was recorded then.
- **Tone**: the short sound a Moment's clip carries just before its asked spot, so the listener knows what the question
  is about (`playback.listen.tone`). Its sound is a sine, a named preset (three sines and the Mac's alert sounds) or a
  sound file cut to 2 s.
- **Review row**: one thing to review in a meeting: an item or a question, with its Moment, its answer choices and its
  state. The window and the terminal show the same rows in the same order (`src/meetings/lib/review-rows.ts`,
  `tools meetings rows`).
- **Presumed**: the choice of a term that is the best candidate the engine scored, other than its suggested spelling
  and the words as heard. A term with no such candidate has no presumed choice. A review row offers it as a respelling.
- **Decision journal**: the append-only record of who decided what in a meeting, when and why: each confirm, reject,
  respell, answer, skip or rename, with its actor (the window, `listen`, an agent and its session, a rule), its reason,
  and the items it changed before and after under one token that an Undo reverts. Comments sent to the listening agent
  are entries too, which no Undo reverts. An agent that drives the Meetings window through accessibility (macos-control)
  clicks as the window, so the journal records it as the window actor ("you"): the service knows a caller only by the
  hello of its connection.
- **Reason**: why a decision was made, in the decider's words: the window's comment field, `--reason` on a command,
  `listen --comment` on an answer, an agent's stated reason. The decision journal keeps it on the entry, and each item it
  decided keeps it too.
- **Seat timeline**: the intervals when a person occupies a room or remote seat. A gap leaves their seat unknown,
  and a change of seat starts a new interval.
- **Call presence**: the intervals when an account is connected to the call. A room person's account can be present
  and muted while a shared microphone picks up their voice.
- **Room person**: someone physically present with the recorder during the relevant interval. They may also have an
  account on the call roster.
- **Voice library**: the collection of learned voice samples and their corrections across meetings and projects.
  A project can use a person's voice learned in another project.
- **Voice print**: a model's numerical representation of a voice in a particular audio clip, used to compare that
  voice with compatible recordings.
- **Sample**: one voice print in the voice library, with a stable identity, an owner and a reference to the speech
  it came from. Moving it to the correct person keeps the same sample.
- **Exclusion naming**: proposing a speaker because other candidates were ruled out. The remaining name is a
  question for individual review.

## Power rules

- **Detector**: one fact about the Mac (battery, lid, keep-awake, power mode, heat, somebody at the desk, load) with its one
  reader, its line in the status and its words for a made-up Mac (`src/utils/power/detectors/`).
- **Condition**: a question about one detector with a limit (`batteryBelow: 50`), and the sentences for a rule and for an
  answer (`src/utils/power/conditions/`).
- **Preset**: a named list of condition groups. One group that holds is enough.
- **Gate**: one piece of work that asks the rules before it starts (`pre-push.typecheck`, `daemon.share-md-auto-sync`). Its
  **title** is the name a person reads.
- **Hold**: the answer "not now". A check on code is left out or refuses, background work waits and is asked again.
