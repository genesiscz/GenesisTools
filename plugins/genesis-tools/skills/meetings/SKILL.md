---
name: meetings
description: Polish a recorded meeting (Wispr Flow, Spellar, Teams) into one trustworthy file - fix misheard terms and code identifiers, re-attribute wrong speaker labels with scored rules, check the source's own summary against the transcript, and log every change as a diff. Use for "polish the transcript", "fix the meeting notes", "who said this in the meeting", "wrong speaker in Wispr", "review learned voice samples", "build a glossary for the meeting", "export and clean the meeting", or any meeting export under a vault `meetings/` folder.
---

# Meetings: export, polish, attribute

A transcript from speech recognition is evidence with known defects: jargon becomes near-misses, a code path is spoken as
words, one speaker label covers several people, and the source's own summary claims decisions nobody made. This skill
turns one meeting into ONE polished file that a developer can trust, and keeps every change checkable.

The tools do the mechanics (`tools meetings`, with `tools wisprflow` for the export); `src/meetings/README.md` lists
every command. The judgement lives here.

Compare two copies of one saved source with `tools meetings diff <left> <right>` or `meetings.diff({ left, right })`.
Cut an exact track range with `tools meetings play <id> --track <kind> --at <t> --to <t> --save` or `meetings.play({ meeting, track, atSec, toSec, save: true })`.
Start capture with `tools meetings record start` or `meetings.recordStart({ meeting })` in the node REPL.
`tools meetings autostart` and `meetings.autostart()` say which sources start a recording, and report the latest failed or partial start, its time and delivery.
`tools meetings autostart on --source recorder` or `meetings.autostart("on", "recorder")` records each call in Teams or Google Meet, without Wispr Flow. Without a source it is Wispr Flow's switch. Turn one on or off only when the user asks.
`meetings.config.get("global.capture.soundWithoutScreen")` reads the sound-only fallback setting (default on).
`tools meetings watch --once` or `meetings.watchOnce()` runs a watcher tick, including the permission preflight.

## Find what was said

`tools meetings search <words...>` (REPL: `meetings.search(["release", "friday"])`) finds the lines of every meeting that
hold all the words, without case or accents, with names and terms corrected. Narrow it with `--project`, `--person`,
`--since` and `--until`; `--json` gives the typed result. Each hit carries its meeting, time, speaker, line and the
`tools meetings play` command for it. Use it before you read transcripts by hand. Quote a phrase as one argument.

## What each source of a meeting gave

`tools meetings sources <meeting>` (REPL: `meetings.sources({ meeting })`) says which source gave the words, and how much of
the meeting each one saw and heard: words, channels, speaking marks, people and sound, with the reason for what is missing.
Read it before you explain why a meeting has few names: "Speaking marks: Read for 7 of 178 minutes" is the answer. It only
reads. `incomplete` names what all sources together do not cover.

`tools meetings sources check --since <date>` (REPL: `meetings.sourcesCheck({ since })`) says for each recording whether the
speakers that our own recorder read from the call window can be believed: `works`, `gaps`, `silent` (nobody was ever marked),
`unread` or `no-call`. To repair a reader, use `--json`: `problems` has the codes, and `shape.path` is a file with masked trees
of the window. Its `classes` list starts with the class names that come and go with the voices, so a new speaker mark is near
the top. A `works` proves a name only when `compared` has another source.

## A recording without a transcript

`tools meetings transcribe <meeting>` (REPL: `meetings.transcribe({ meeting })`) writes our own recorder's sound down with
a local model, for a recording that no other source has. Read the preview first: `--dry-run`, or
`meetings.transcribePreview({ meeting })`. It takes minutes, and a stopped run goes on where it was. After a recording the
engine's job does this by itself, so check `tools meetings jobs --meeting <meeting>` before you start one. The user turns
that off with `tools meetings jobs set ownWords off`, or in Settings → Meetings → Engine.

- 🛑 `--provider <name>` of a cloud provider sends the sound to a server and can cost money. Use it only when the user
  names the provider.
- The words come from a speech model and hold mistakes, most of all in names and terms. Do not quote one as exact.
- `use: "comparison"` means that another source owns the lines: nothing in the meeting changed.

## The summary of a meeting

`tools meetings summary <meeting> --json` (REPL: `meetings.summary({ meeting })`) reads the saved summary: `decisions`,
`asks` with an `owner`, and `questions`, each with the transcript lines it cites. It asks no model. The user sees the same summary in the Meetings window:
**Summary** in the meeting's header.

- 🛑 `--make` sends the whole transcript to a language model. Run it only when the user asked for a summary of that
  meeting. Read the preview first (`--make` without `--yes`, or `meetings.summaryPreview({ meeting })`), then
  `--make --yes` or `meetings.summaryMake({ meeting, replace: true })`. A refusal names its reason: tell the user, and do
  not change a model setting to get past it.
- `[Name]`, or `owner.guess: true`, is a guess. Never repeat it as a fact, and never confirm a speaker from a summary.
- `state: "older"` means that the transcript changed after the summary was made. Say so when you quote it.
- `jobs set engine.afterFinish summary` makes one after each automatic finish. It is off by default; change it only when
  the user asks. The receipt of `finish` then has `summary: { state, text }`.

## Explicit local finish

When asked to run the local finish operation on an existing meeting, use `tools meetings finish <meeting> --json`
or `await meetings.finish({ ref, intent })`. The command makes an intent when you give none, prints it, and returns it in
the receipt; the REPL call takes yours. Repeat a lost call with the same inputs and `--intent <id>`. Read `status`, `reasons` and `committed` from the receipt. Open the document at `document.path` when provided.
If the receipt is partial, report its reasons and leave the unsupported claims open. On conflict, report the cause and preserve
the previous output, including any hand edits.

For `--mode three-pass`, a `review` receipt provides a blind packet. Collect observations against its timed targets. Send
`{ packetId, sourceRevision, observations }` with `--mode three-pass --review <file>` or the REPL `review` argument, using a
fresh intent for the submission. Request a fresh packet if its source changed.

## The engine's own guesses after a recording and after answers

After each recording the engine runs `suggest` by itself and leaves suggested items; it applies none. Before you work on a
recent meeting, check whether that run is over: `tools meetings jobs --meeting <meeting>` or
`await meetings.jobs.list({ meeting })`. A job row says its `state`, why it waits (`waitsFor.text`), its step
(`progress`) and what it left (`result`, with `notes` on what the meeting lacked).

A run that starts by itself waits for the final lines: a meeting app writes a draft during the call and replaces it
minutes after the end, with other lines and other speakers. Do not decide lines of a meeting that ended minutes ago.

| CLI | REPL |
|---|---|
| `jobs follow <job>` (live, exit 0 done, 1 failed or cancelled) | `meetings.jobs.log(id, after)` and `meetings.jobs.show(id)` |
| `jobs start <meeting>` | `meetings.jobs.start({ meeting })` |
| `jobs start <meeting> --on-power` (many meetings: only on power, after every other job) | `meetings.jobs.start({ meeting, onPower: true })` |
| `jobs cancel <job>` | `meetings.jobs.cancel(id)` |
| `jobs settings [--project <name>]` | `meetings.jobs.settings({ project })` |
| `jobs set engine.afterAnswers off` | `meetings.jobs.set({ key: "engine.afterAnswers", value: "off" })` |
| `jobs set engine.otherMeetings off` | `meetings.jobs.set({ key: "engine.otherMeetings", value: "off" })` |
| `jobs set witnesses name` (facts of a meeting name its voices, and teach no other meeting) | `meetings.jobs.set({ key: "meetings.voices.witnesses", value: "name" })` |
| `jobs set unknown each` (every meeting asks about an unknown voice itself) | `meetings.jobs.set({ key: "meetings.voices.unknown", value: "each" })` |
| `jobs set engine.afterRecording off` | `meetings.jobs.set({ key: "engine.afterRecording", value: "off" })` |

While the job runs, `suggest` and `finish` refuse with `job-running`: add `--wait`, or follow the job and repeat the
command. Never cancel a job the user did not ask you to cancel. A read (`show`, `items`, `transcript`, `export`) works, but
its answer lacks the new guesses; the line on stderr and `job` in `--json` say so. Change these settings only when the
user asks for it.

A minute after the user's last statement about who speaks, or when their `listen` round ends, a job with the trigger
`answers` guesses the other lines again. It uses the voices an earlier run saved and asks no model, so do not run
`suggest` for that: wait for the job. Your own decisions start no job. When its `notes` say that the voices are not saved,
`jobs start <meeting>` hears the recording once; ask the user first, because it takes minutes of processor time.

Ten minutes after the last answer or voice correction in any meeting, jobs with the trigger `voices` run in the other
meetings where the changed voice gives a line another name. `reason` says why ("The voice of Alice got better in another
meeting."). So after the user corrects a voice sample, do not run `suggest` over the old meetings: their names
follow. Only a meeting whose voices are saved can follow (`jobs start <meeting>` hears it once).

## Engine mode per project and meeting

Every step that plans a meeting (`suggest`, `finish`, the voice refresh, enrolment) runs one engine mode, decided the
same way: the call's `--mode`, else the mode saved on the meeting, else its project's, else the command's default
(`automatic` for both). Set it once with the project, before working on its meetings:
`tools meetings projects mode <project> automatic` or `await meetings.projects.mode({ project, mode: "automatic" })`.
A meeting's own mode wins: `tools meetings mode <meeting> three-pass` or `await meetings.open(id).mode({ mode })`.
Without a mode both read what is saved and what each command runs; `--clear` (`clear: true`) removes it. Both answers
(and `--json`) also list every mode as `choices` (`id`, `title`, a one-sentence `description`) and each command's
`defaults`; read the descriptions there instead of guessing what a mode does. The Meetings window has the same pickers:
"Engine mode" on a project's summary and "Mode for this meeting" in the Context tab. `suggest` and
`finish` print the mode they ran and where it came from. `finish` refuses a saved `legacy` or `guarded` mode with the
command that changes it, because those modes publish only through `meetings polish build`.

## Asking a language model

The engine may ask a model who each voice is, from the words alone, through one door with saved settings:
`tools meetings models show [meeting] [--project <name>] --json` or `await meetings.models.settings({ meeting })`. Each
row has its value, the level it came from (`project`, `global`, `default`) and `choices` with a sentence each. Change one
with `tools meetings models set <key> <value> [--project <name>]` (`--clear` removes it) or `await meetings.models.set(…)`.

- The default is subscription accounts only. 🛑 Never set `models.access` to `all` unless the user asks for it: an API
  account costs money for each call. When a call is refused, tell the user the reason; do not change the setting.
- `models.runs server` is refused with `no-server`, because no server can be connected yet.
- `tools meetings models calls <meeting>` lists what was asked, with the model, the tokens and the outcome, and
  `tools meetings models call <meeting> <id>` prints one whole question and answer (REPL: `meetings.models.calls` and
  `.call`). Read these first when a name from the words looks wrong. They hold the transcript: do not paste them into a
  shared place.

## Why a voice has its name

In `automatic`, each anonymous voice of the recording gets one guess for all its lines from two witnesses: the sound
(its prints, and the facts of the meeting: whom the call marked, who was muted or away, who sat at the microphone) and
the words (who is called by name and answers, the verbs a person uses
about themselves, how the person talks in confirmed lines of other meetings). Nothing here applies a name.

- `tools meetings evidence <meeting> --raw` lists them as `voices`, and `await meetings.open(id).lines({ withSuggested:
  true })` returns the same list beside the lines; each line's `voiceGroup` is its voice there. A row has the `state`,
  what the `sound` and the `words` say, the rules with up to three line indices, and the open `question`.
- `facts` in a row are what the meeting itself knows: `witness`, `person`, `says` (`is` or `is-not`) and `seconds`.
  `sound.witnessed` means that they name the voice for sure. `tools meetings show <meeting>` prints them as sentences,
  and so does the reason of each line (`rows <meeting> --json`, `await meetings.open(id).items.rows()`). A voice named this way
  still asks once when the person has no saved sample. Never answer that question yourself: the answer teaches a voice.
- `meetings.voices.witnesses` (`teach`, the default, `name` or `off`) is the owner's decision. Read it with
  `tools meetings jobs settings --json` or `await meetings.jobs.settings()`, and never change it unasked.
- `askedIn` in a row means that the question about this voice is open in another meeting (`meeting`, `question`), because
  the voice speaks in both. Answer nothing here: the answer there starts the run that names it here. `answer` in it is the
  person who was answered. `tools meetings voices unknown --json` or `await meetings.voices.unknown()` lists each unknown
  person of several meetings with `voices[]` (`id`, `meeting`, `question`, `state`: `asks`, `waits` or `none`).
- When a person says that two of these voices are not the same, save it with `tools meetings voices apart <id> [<other id>…]`
  or `await meetings.voices.apart({ voice, from })` (`--undo`, `undo: true`). Never do it from your own doubt.
- `agreed` asks nothing. `voice-only`, `words-only`, `conflict` and `neither` ask one question for the whole voice. The
  answer names the lines that its clip plays; the voice's other lines take the name as a guess with a percentage. A
  voice with too little speech asks nothing. Read the quoted lines before you answer such a question yourself, and never
  answer it from the percentage.
- A run closes an older question about single lines (`evidence.retired: "voice-decides"`) when the lines have a decided
  name, or their voice has a sure name or a question of its own. A later run opens it again when that ends.
- A question with `evidence.reason: "contradicted-answer"` asks about lines that an earlier answer gave to one person
  while another person's voice is heard in them. Its answer changes exactly the lines in `evidence.contradiction.lines`;
  the first person, or a skip, keeps them. Only a person who hears the clip can answer: `tools meetings listen
  <meeting> --item Q3`, or the window. `rows` and `await meetings.open(id).items.rows()` list it like any question.
- `[Person 1]` is a voice nobody could name. It is no person: do not add it to the people.
- A witness `transcript` on a voice means that only the source wrote this name. It is a guess, and the voice still asks.
- `words.witness` (`tools meetings models set`) is `rules` by default, `off` keeps the sound alone, and `model` also
  asks a model once about the voices the rules leave open. The rules know Czech and Slovak.
- A line that a room person and a call person share comes as two guesses (`voices`, `segments` and
  `evidence.voiceTurns.placement: "channels"` on its range), cut at the word where the recorder's own segments change
  channel. Reject the range when the cut is wrong: the line is not cut again. `tools meetings models set cutLines off`,
  or `await meetings.models.set({ key: "words.cutLines", value: "off" })`, turns the cuts off.

## Two modes

- **Three-pass, the default when an agent runs this skill.** The tool gathers the facts and judges nothing; the agent
  judges them with the meeting's context; the user answers by ear only what the agent cannot settle; the agent
  finishes with the answers.
- **Automatic, for a run without an agent or as a second opinion.** `tools meetings suggest <meeting>` scores the
  speakers and the terms with the rules and the word check, writes suggestion items, and picks the listen questions
  itself. The agent then only reviews the items and answers what `listen` left open.

Both modes share the meeting record, its items and `tools meetings listen`.

Before you read a large output or start a pass-2 agent, read [efficiency.md](references/efficiency.md): the cheap door of each step with its size, the agent brief and the code-mode traps.

For an isolated store, prefix **every command** with the same `GENESIS_TOOLS_HOME`, including reads, playback and the
answer subscription. For example, `GENESIS_TOOLS_HOME=/path/to/isolated/home tools meetings show <meeting> --json`.
A missing meeting names only the store that was searched. To find which store holds an id, run
`tools meetings locate <id>` (REPL: `meetings.locate(id)`); it names the `GENESIS_TOOLS_HOME` to use. When its scan of the
scratch folders stops at its folder bound, it says so (REPL: `{ stopped: { folders, roots } }`) instead of "No store holds":
search a smaller folder with `GENESIS_TOOLS_AGENT_SCRATCH_ROOT=<folder> tools meetings locate <id>`.

To name one line, run `tools meetings people assign <meeting> <person> --line <time>` (REPL:
`meeting.speakers.assign("<person>", ["12:34"])`). When two lines start together, the answer names both; give one as
`12:34#41`. When several people speak on the line, name nobody: `tools meetings
people assign <meeting> --several --line <time>` (REPL: `meeting.speakers.several(["12:34"])`). `tools meetings finish` prints this command when lines have no name.

## Procedure (three-pass)

1. **Export raw, never edit it.** `tools wisprflow meetings export <id> --dir <topic>/meetings/<date>-wisprflow
   --timestamps`. The raw `Transcript.md`, `Summary.md` and `meeting.json` stay next to the
   polished file. Details: [wisprflow.md](references/wisprflow.md).
2. **Pass 1, collect the facts.** Create or link the record with
   `tools meetings new --source wisprflow:<id> --project <name>`. For an existing record, check its project and set
   it with `tools meetings set <meeting> --project <name>`. Confirm each person's join and leave window from
   `evidence --raw` before pass 2. Unknown indicator intervals are missing evidence.
   The record links the transcript, people, calendar entry, attendance and platform sections. `tools meetings
   evidence <meeting> --raw` prints the facts per line (label and its origin, text, microphone share, the people shown
   speaking or muted, who was present) and, for the terms, the vocabulary, the runs that sound like a vocabulary term
   and the words no layer of the word check knows, each with its verdict. The check uses each language's configured
   provider unless you pass `--word-check`. The `terms.documents` field lists each passage that reads a document line aloud
   (`readAloud`: the heard words, the line and its text) and each spoken path or identifier (`identifiers`). It has
   no rule weights and no confidence.
   Each unknown word, vocabulary run and spoken identifier also gets a `screen` list: the OCR lines of frames within
   60 s that sound like it (`atSec`, `frame`, `form`, `text`, `score` 0 to 100, `via` when a candidate term or the
   identifier matched). A one-word screen form whose first sound is one speech-to-text confuses with the heard one
   (`ČNApi` or `CHNAPI` heard, `con-api` on screen; b/p, d/t, g/k, h/k, v/f, s/z) is listed too, at 90 % of its score;
   about one such line in three named another word on three recorded meetings, so check it on the frame. A heard word
   that the screen shows only at the end of a longer OCR word (`N'OrderTemplate`, `AppValidator`) is listed as that end
   when it scores 85 or more at 90 %; a candidate's spelling matches whole screen words only. The top-level `screen` key names the screen record (`ocr`, `frames`, `fromSec`, `toSec`) or says
   `recorded: false`. Read those lines before you ask the user about a word, then confirm with
   `tools meetings screen <meeting> --at <time>`. `--screen-lines <n>` sets the lines per entry (default 3, 0 = none);
   in the node REPL: `meetings.open(id).evidence({ raw: true, screenLines, wordCheck })`.
   A line whose speaking indicator was not read to its end has `speakingUnknown: true` and an empty `speaking`; the names
   that the last good reads showed are in `lastKnownSpeaking` (`s[?…]` in `--format lines`), a hint and never a proof.
   Every timed line has `channel.micShare`, `null` when unknown. `meeting.labels` includes first own indicator/join
   and early-label counts; `meeting.indicatorGaps` names long missing observations. Indicator-only people have origin
   `indicator`. `--format lines` gives a compact legend and 48-character text prefixes with mic %, energy, speaking
   and muted names; read raw JSON for the full text. `localSpeechOutput` identifies matching local audible speech.
   For one stretch, `tools meetings look <meeting> --from 23:50 --to 25:00 --json` or `meetings.look({ meeting, from: "23:50", to: "25:00" })` returns its lines, speaker evidence, attendance, open questions, items and screen text changes. Both bounds are inclusive.
   Pull the documents the meeting discussed (read-only). Save the version the meeting read with
   `tools meetings context add <meeting> <file> --before-meeting`, or choose a known commit with `--rev <sha>`.
   The first flag uses the meeting start, not its end. Both save the chosen text and full commit inside the record;
   later file changes, deletion and duplication retain it. Check `evidence <meeting> --raw` for the expected
   `terms.documents.readAloud` and `terms.documents.identifiers`. Without either flag, the ordinary file-reference
   fallback still applies. Check the project dictionary with `tools meetings dictionary show --project <p>`.
  A term item with the rule `fixed-before` is a spelling fixed "everywhere" in an earlier meeting of the project.
  With `evidence.reviewOnly` it is a proposal: read its sentences, then confirm or reject it.
   Ask the user about missing roles, aliases and uncertain join or leave times. Keep unknown roles open.

   **Seats and voices. Strongly recommended before pass 2.**

   For a disputed line, `tools meetings evidence <meeting> --line-eligibility <index> --json` and
   `await meetings.lineEligibility({ meeting, line: index })` return the same choices, excluded people and reasons,
   channel and review-only flag. The first source transcript line is 0.

   - Run `tools meetings seats <meeting>` or `await meetings.seats({ meeting })` and read the reasons. Someone listed in the call may have sat in the room.
     Somebody seen speaking on the call with their own microphone on is suggested on the call. Somebody who was never seen
     speaking stays unsure, with the two commands that seat them.
     Run `tools meetings seats <meeting> --apply` or `await meetings.applySeats({ meeting })` to save the suggestion when seats are missing. Ask where anyone
     marked unsure sat. Use `--room` and `--remote` for corrections. Use `--replace` to change saved seats.
     Both REPL calls also accept timed entries, e.g. `room: [{ name, fromSec: 30, toSec: 90 }]`. Supply the person's
     room and remote intervals together when they move. Omitting the end keeps the seat through the rest of the meeting.
   - `tools meetings people devices list --offers --json` and `await meetings.roomDevices({ offers: true })` list confirmed devices and the meetings behind each question. The owner uses `people devices map <account> [--group <id>]`, `unmap <account>` or `answer <meeting> <account> yes|no`. The REPL twin is `meetings.decideRoomDevice({ action: "answer", meeting, account, group, meetings, yes })`. Pass the group and meeting IDs shown in the offer. A no keeps the account eligible as a person and closes its offer. An account whose name reads like a meeting room (a room word, a floor, an address) is offered after one meeting; it stays a possible speaker until the owner says yes.
   - Check the top-level `voice` in `tools meetings evidence <meeting> --raw` or `tools meetings show <meeting> --json`, or call `await meetings.voiceReadiness({ meeting })`.
     `people` counts project samples per attendee. `ready` means seats are set and each occupied side of the recording
     has samples from at least one person on that side. Without seats or usable samples, voice naming is off and
     people in the room or on the call can stay unnamed.
   - Run `tools meetings voices backfill --project <p>` or `await meetings.backfillVoices({ project })` to recover samples from earlier speaker answers and names
     proposed by voice that a person confirmed individually. An answer an agent relayed with `listen --answer` is not a
     person's answer, so backfill skips it ("no human speaker decisions") until the user confirms it with `--confirm-relayed`
     (below). To select meetings directly, pass their IDs in place of
     `--project <p>`. Backfill can recover a line before seats are set, using the line's mic share. Add `--dry-run`
     to see counts per meeting and person. The matching REPL call is `await meetings.backfillVoices({ meetings: [meeting], dryRun: true })`. Repeating the command counts existing samples separately.
     For a meeting that was answered before ranges kept their voice, it first hears the recording (minutes, also with
     a dry run), so that the other answers about a voice can refuse a wrong sample.
   - Hand enrolments and lines a person named by ear (assignments) teach only voice guesses, and only when the owner
     chose so in `meetings.voices.guessFrom` (`answers`, the default, takes neither; `enrolments`; `assignments`).
     Never change that key yourself: it is the owner's decision. With `assignments`, the same backfill cuts a sample
     from each assigned line that a finish run hears as one whole voice; an agent's assignment never gives one.
     `voices --json` (`await meetings.voices.list({ scope })`) names the decision and item that taught each sample in
     `samples[].decision`. `soundsLike` and `otherLine` mark a sample that supports no name. `nearHeard` is the number
     of samples a person played that decided it: those of `soundsLike`, or else those of its own person.
   - `meetings.voices.wholeVoices` (`answers` or `off`; a project's own value is
     `projects.<name>.voices.wholeVoices`) lets an answer teach the whole voice it names, for guesses only. When it is
     not set, only an answer in a meeting without a project or about a voice of several meetings does. It is the
     owner's decision too: read it with `tools meetings config show --json` or `await meetings.config.get()`, and
     never change it yourself. An agent's answer never teaches a whole voice.
   - A join of two recordings that both use a speaker label (`Speaker 1`) gives the later recording's lines that label
     as `Speaker 1 (2)`, so two people never share one label; `tools meetings join <a> <b> --json` and
     `await meetings.join({ meetings: [a, b] })` name the map in `parts[].relabeled`.
   - After a join, a line keeps one sample: its sample saved under the later recording's old id counts for the joined
     meeting, and backfill reports it as present. A backfill from before this fix may have saved such a line a second
     time. Run `tools meetings voices dedupe --dry-run` (`await meetings.dedupeVoices({ dryRun: true })`) to list
     those repeats; readers already count each line once. Ask the user before running it without `--dry-run`; it
     keeps the first sample of each line, and its correction receipt keeps the removed rows.
   - Run `tools meetings voices preview <meeting>`. Check proposed names, times and refusals. The pass can also
     use certain lines from this meeting as temporary samples. It excludes the line it is scoring. A person without
     a sample can still be proposed if they are the only such person present on that seat, the voice clearly matches
     none of the enrolled seat-mates, and the lines sound like one speaker. Check that suggestion by ear.
     A line marked `[few-samples]` waits: three or more people share its seat, and one of them has fewer samples than
     `speakerLabels.voice.minSamples` (default 2), so the voice leaves that person out. Answer or confirm one more of
     their lines to add a sample. A line marked `[unsampled-present]` waits for a sample of a present person. A remote
     person whom the call's speaking indicator never shows speaking in the meeting, while it shows other remote people
     speaking, holds no line back (`speakerLabels.voice.skipUnsampledNeverSpeaking`, on by default).
     Run `tools meetings voices apply <meeting>` (REPL: `meetings.voices.apply({ meeting })`) to save the speaker
     suggestions for review. A range you add with `items add` outranks an automatic seat or voice range on its line,
     except the name of a whole voice that is sure (80 % or more) or surer than your range, when you stated yours before
     that name existed. A range built on the user's answer outranks both, and a confirmed range outranks all of them. Between two ranges of one kind the higher confidence names the line,
     the later one only on a tie. One pass runs
     per meeting at a time, also across the service and the CLI: a second call waits for the running one, then runs. A
     pass that an answer overtook plans again from the saved record, so it never overwrites the answer, and a pass that
     changes nothing leaves the record as it was. When the voice later names someone else at or above the apply
     threshold on a line that only the voice named, the pass renames its own range in place (same item, no question).
     Below the threshold, or when a seat or the attendance backs the earlier name, it asks "A or B" instead.

3. **Pass 2, the agent judges.**
   First run `meeting.items.byChannel({ label, dryRun: true })` with the stored seats, or `tools meetings items by-channel <meeting> --label <label> --dry-run`. Inspect the plan before applying with `dryRun: false`. The shipped `meetings-attribute-by-mic` REPL preset takes meeting, label, room, remote and dryRun parameters. When a line refers to something on the screen, read `screen --at` before attributing the idea.
   Attribute speakers with [speakers.md](references/speakers.md), then build the glossary and fix terms with [polishing.md](references/polishing.md). Settle
   what the context settles, and store every finding in the record with its confidence and the facts it rests on, all
   in one `tools meetings items add <meeting> --from-file <json>` call: an array of objects named like the flags
   (`tools meetings items add --help`). Before insertion, inspect the batch with
   `tools meetings items add <meeting> --from-file <json> --plan`: it previews each finding independently, naming
   zero-based line indices and each line's first eight words. Planning requires a local transcript, never falls back
   to a remote source, and writes nothing. A retry of the same batch retains equal open findings and reports their
   IDs; question refs still resolve to retained IDs. Use `--allow-duplicates` only for an intentional second copy.
   The REPL equivalent is `meeting.items.add({ findings, allowDuplicates: true })`; ordinary calls return retained
   IDs in `duplicates`, and `meeting.items.add({ findings, plan: true })` is `--plan`. A question that changes no
   line plans as applied on the lines its range covers, as `items add` stores it. The kinds:
   - `speaker-range`: `from`, `to`, `label`, `speaker`. `to` is the START time of the last line of the range, as
     `evidence --raw` prints it: a range takes every line of its label that starts inside it, so the end time of the
     last line can pull in the next line of the same label.
   - `term`: `at`, `heard`, then one of `proposed` (the right spelling), `meaning` (a spoken path: the identifier shown
     after the heard words, D1; write it without backticks, the transcript adds them) or `quote` (`{ "text": "<the part of the document line that was read>", "source":
     "čte z <document>, ř. <line>" }`, D8). `proposed` fixes the words wherever they are heard; add `"scope": "line"`
     when the same words are right elsewhere. Put the words that agree with the fix into `heard` too ("nějakej
     implementátor" becomes "nějaká implementace"), or the fixed sentence breaks its grammar. A real word the word
     check flags needs no item: note it for the glossary of step 6 as `keep`.
   - A stem `term` may supply `heardStem` and `proposedStem` together. Recognized Czech endings are preserved across
     occurrences; `scope: "line"` still limits its reach. CLI: `--heard-stem` and `--proposed-stem`.
   - `removal`: `from`, `to`, `heard`, confidence and reason. Confirmed local speech findings hide the matching line
     only in the corrected view. Raw source text and the read-only speech history stay intact.
   - `join`: `at` (the start of the line after the cut) and `joined`. The first word of the line after the cut moves
     to the end of the line before it. For a cut word, `joined` is the whole word ("dotáhnu") and the parts are glued;
     for a sentence cut between two whole words, `joined` has a space ("jsem zvědavej") and the space stays. `label` is
     a source label: the joined line takes the voice that the ranges give to that label at that time. Leave it out to
     use the label of the line after the cut.
   - `label` with `"meaningless": true`: `from`, `to`, `label`, `reason`. The label does not track one person in this
     stretch (diarization put several voices under it, so its name says nothing there). Its lines there count as
     unlabeled: the rules take no hint from the label, and the transcript marks each line no range or join gives a
     voice as `[nejasné: "<label>"]`. One such finding replaces a range per line for the lines you cannot attribute;
     keep a `speaker-range` for each line you can.
   - Two lines can start in the same second. `items add` then warns and names both lines by index; reject
     that item and add the finding again with `"line": <index>`, or it does not apply.
   - A `"line"` narrows a `speaker-range` only when its `from` and `to` are that one second. On a wider range it changes
     nothing (the range takes every line of its label inside it), and `items add` warns about it.
   - Store only re-attributions: a line that stays with its own label needs no range. Group consecutive lines of one
     label that go to the same person on the same evidence into one range, with the lowest confidence of its lines;
     start a new range where the evidence changes.
   - `question` (for a line or a word that stays under 60 % and matters, within the question budget in speakers.md):
     `from`, `to`, `about` (`speaker` or `term`), `question`, `choices`, `heard` for a term (on a speaker
     question it only places the playback; the line's words stay as said), and `decides`. Give each
     finding the question settles a `ref` (a short name such as `"r-14"`) and list the refs in `decides`; the tool
     turns them into the new item ids, so the user's answer confirms or rejects those findings. Write the question in
     the user's language, and `choices` as a JSON array (the `--choices` flag splits at commas).

   The transcript applies the findings in this order: joins, ranges, open speaker marks, renames, quotes and meanings,
   term fixes, the project dictionary, then open words. So a quote or a meaning protects its words from the later
   fixes, and a term fix wins over a dictionary entry for the same words: when the dictionary gives the wrong
   grammatical case on one line ("UVČ" becomes "UIčko" after a genitive), store a `"scope": "line"` term fix with the
   right form ("UIčka"). `items add` and `transcript` print each item that did not apply and why (`i42 did not apply:
   no "X" at 37:43`); fix that finding instead of ignoring the warning. `items add` (REPL: `meeting.items.add`) also
   warns when the screen within 60 s of a term fix shows another spelling of it (`the screen at 01:10 shows
   "ContentRows" …, not "ContentRoes"`): open `tools meetings screen <meeting> --at <time>` and fix the term before
   it is confirmed, since what the screen showed wins (polishing.md, D7).

   Check every `readAloud` and `identifiers` fact against the transcript before you store it: the line number can be
   off, and a match can be a false one. A context document can be newer than the meeting and already hold its
   outcomes: read the version from before the meeting (`git log --before=<meeting start> -1 -- <path>`, then `git show
   <sha>:<path>`), and use a later version for spelling only, never for who said what.
4. **Pass 3, the user listens.** Give the user `tools meetings listen <meeting>`: it shows one question, plays its clip
   with a tone before the asked words, and waits for the answer; Esc goes back one step and undoes only what the
   previous answer changed, so your own `items add` during the round stays. Use `tools meetings listen <meeting> --item <Q12|id>`
   to ask one question. Find its number in the `Q` column of `tools meetings items <meeting>`. A speaker question whose
   stretch is longer than `playback.listen.longestClipSec` (30 s) plays one part of it, around the line it asks about.
   The answer names the lines of that part, and the other lines keep their guess (`await meetings.open(id).items.rows()`
   says "It names 3 of 8 lines"). To name a whole stretch, assign it: `tools meetings people assign <meeting> <person> --from <time>
   --to <time>`. Listen reuses a
   person's answer when it covers every line, including answers on the source meeting of a copy. It asks about
   conflicting answers, partial coverage and lines the user has yet to decide. Use `--ask-known` to hear known
   questions again. Spot-check results report the reused and newly asked answers separately. While the round runs, run
   `tools meetings listen <meeting> --subscribe-answers` under your Monitor tool (or as a background command): it prints each answer as one JSON line the moment it is given and exits when the round ends,
   so you act on each answer while the user is still listening. Do not poll the record. When the user reviews in the
   Meetings window, add `--with-comments --follow`: the comments the user sends from a transcript selection arrive on
   the same stream (`"type": "comment"`, with the text, the selected words and the transcript `target`; answer lines
   then carry `"type": "answer"`), and the window names you as the listener while the command runs. Read each comment
   after acknowledging it with `tools meetings comments read <meeting> <id>`. If the user withdrew it first, skip it.
   `tools meetings rows <meeting> --json` shows the questions as the window does.
   When the user has time for questions and named no meeting, give them `tools meetings listen --queue`: the open speaker
   questions of every meeting, the one whose answer reaches the most lines first. `tools meetings queue --json` (REPL:
   `await meetings.queue({ project, limit })`) reads that list. Its `settles` counts the lines that an answer reaches, and
   only the played ones become confirmed. You cannot answer `--queue` yourself: it refuses an agent. In the Meetings
   window the same list is "Open questions" in the sidebar (⌘4), where a click opens the meeting at that question.
   To relay an answer the user gives in chat: `tools meetings listen <meeting> --item Q12 --answer "<text>"` (REPL:
   `meeting.items.answer({ question: "Q12", answer, reason })`). When the reply has a `check`, show its message and
   choices to the user and send the choice that the user picks; never choose yourself. A relayed answer (`listen --answer`, or
   `items confirm|reject --relayed`) is saved as your answer, opens a window that asks the user whether the answer is
   theirs, and prints a FOR AGENTS STOP block. After the user answers that window, run `tools meetings listen <meeting>
   --confirm-relayed <items...>` (REPL: `meetings.confirmRelayed({ meeting, items })`); several of your answers go into
   one window. Only the rows the user leaves ticked become the user's decisions and feed voice learning and `voices
   backfill`. The same command again reads the newest request for those rows. When that request ended without the
   user's answer (withdrawn, timed out, unreachable) or no window shows it any more, the command posts a new window with
   the rows as the current version shows them, so do not withdraw a request yourself to ask again. After the user's Not
   now it posts nothing; add `--ask-again` (REPL: `askAgain: true`) only when the user asks to see the window again.
   A finding the user names in chat (who speaks in a range, how a word is spelled) is the user's decision, not only a
   suggestion: add it with `tools meetings items add`, then run `tools meetings confirm <meeting> <id> --reason
   "<the user's words>" --relayed` (REPL: `meeting.items.add({ findings })`, `meeting.items.confirm({ ids, reason })`,
   then `meetings.confirmRelayed({ meeting, items })`). `items add` has no `--relayed`: an added item is a
   suggestion, and the confirm is the decision the window makes the user's. To have a person's voice learned from a stretch that no question covers, give the user a stretch where only that person
   speaks and ask the user to listen to it (`tools meetings play <meeting> --at <start> --to <end>`). When the user says
   only that person speaks, run `tools meetings voices add <meeting> --from <start> --to <end> --person "<name>" --confirmed`
   (REPL: `meetings.voices.add({ meeting, fromSec, toSec, person, confirmed: true })`). From an agent it saves nothing
   yet: it opens a confirmation window for the user, with a Play clip button, and prints a `==== FOR AGENTS: STOP ====`
   block. Stop, ask the user to answer that window, and run the same command again after the user confirms. After
   Not now, do not ask again for that stretch.
5. **The agent finishes.** Take the answers from the subscription (or `tools meetings items <meeting> --kind
   question`) and carry each one to the other lines with the same evidence. Ask what is still open in rounds (the `grilling` style): numbered questions
   with concrete quotes and timestamps, one recommendation each. Every question about a line the user can hear, in chat or
   in a numbered decision, carries the line's play link (`https://genesis.tools/meetings/play?meeting=<id>&at=<time>`,
   as `tools meetings transcript <meeting> --play-links` prints it) and the command `tools meetings listen <meeting>
   --item <Q>`, so the user listens from the question itself. A quote without its link is not a question. Never settle a person's identity or a business term
   by guessing. `transcript` applies suggested findings only with `--with-suggested`; use that flag to preview
   unsettled findings. An open speaker question keeps its proposed voice as `[Name: NN %]` at every confidence.
   Without the flag, choices carry no borrowed range confidence. A complete supplied unclear term mark is rendered
   once. Confirm the findings settled by evidence or the user's answers with `tools meetings confirm <meeting>
   <settled-item-ids>` before writing the polished file; keep unresolved findings open and visibly marked.
6. **Write the one polished file** in the layout of [polishing.md](references/polishing.md#the-polished-file), then
   correct the source's summary against the polished transcript. Do not assemble it by hand: write the authored part
   (parts with their records and time tokens, intro, participants, glossary, references, `summary` and its diff under
   the top-level key `summaryDiff` (never `summary.diff`), extra sections, unresolved readings, transcript marks, overrides) into `<name>.polished.ts` as
   `export default defineMeetingsPolished({ … })`, then run `tools meetings polish build <name>.polished.ts`
   (REPL: `meetings.polish.build(file)`). It writes `<name>.polished.md` from that file and the live records: each
   part's transcript with `--with-suggested --apply-above 70`, the speaker and term diffs with confidence and evidence,
   lines per person by band and the open questions with their `Q<n>` numbers. `[[t:MM:SS]]` in any text is a play
   link into the part whose `token` is `t`. The fixed phrases ("něco jiného", the screen lines of an unresolved
   word) come from the meetings config's `languages.<code>.render.polished` for the meeting's language; set `language`
   in the `.ts` for a meeting in another language, and `phrases` only for a wording this one file needs. Change the
   file, never the markdown: the build stamps it and refuses to overwrite a hand edit; `--check` (REPL: `meetings.polish.check(file)`) says clean, stale or hand-edited. A draft
   `<name>.polished.json` becomes the `.ts` once with `tools meetings polish init --from <json>` (REPL:
   `meetings.polish.init(from)`); so does a hand-written `<name>.polished.md` with no `.ts`
   (`--from <md> [--record <id...>] [--all-links]`, REPL: `meetings.polish.init(md, undefined, records, allLinks)`;
   `--all-links` also makes tokens of the play links of an older meeting id or a `6:07` time): the sections the records
   would write stay frozen as `overrides.sections`, so run `--check`, then `--force` once, then delete an override to
   hand that section back to the records. That first build also drops the front matter keys the `.ts` took over
   (`adopted.frontmatterKeys`: `meeting_record`, `share_link`, `<source>_id`) and writes its own names. A vault folder needs `tools link install` once so the import resolves.
7. **Report**: the file link, the count of changes per kind, the `[nejasné: ...]` count, and every decision that
   contradicts the documents.

## Procedure (automatic)

1. Export raw (step 1 above) and `tools meetings new --source wisprflow:<id>`. For an independent automatic
   comparison of an existing meeting, run
   `tools meetings duplicate <original> --title "Automatic comparison" --without-items --json`, then use its
   returned id for the remaining steps. The copy retains sources, context, frames and sound, but starts with zero
   items and an empty decision journal; do not edit meeting.json by hand. `--no-items` is an alias. Copies inherit
   the original project and do not ask for project assignment again. A normal duplicate retains items and copied
   journal tokens with `copiedFrom`; its Undo changes only the copy. An older journal naming another meeting is
   refused: use a clean copy or resolve that incompatibility explicitly before Undo.
2. Follow the seats and voices steps above, then run `tools meetings suggest <meeting> --attendance teams`. The meeting needs its project first: without one, `suggest`
   exits 1 with the `tools meetings set <meeting> --project <name>` command (a terminal shows the project picker
   instead). Attendance uses the linked source's title and
   transcript clock, including for a renamed copy. Unavailable platform attendance warns, skips E2 and saves the
   other suggestions. When no Teams chat of that title has the call, the one call with more than one person that
   started within 10 minutes of the recording is used, and the note says so. If several Teams chats match, the warning shows the first three by last cached call.
   Each includes the full ID, chat participant count and command to inspect attendance. Select a known chat with `--attendance-id <threadId>`,
   or `meeting.items.suggest({ attendance: 'teams', attendanceId: '<threadId>' })` in the REPL. Invalid input and
   unreadable or malformed attendance files still fail. The term rules use each language's configured word check.
   Use `--word-check` to override it for this run. Hunspell dictionaries download on first use.
3. `tools meetings listen <meeting>` for the user, with `--subscribe-answers` for you as in step 4 above, then review
   the items (`tools meetings items <meeting>`) and decide each one
   with `tools meetings confirm <meeting> <items>` or `tools meetings reject <meeting> <items>`.
   `automatic` also names each voice group of the recording as a whole. A line that its own voice names keeps that
   name. A participant's name that the source wrote is one witness: it stays plain when the line's voice agrees or one
   person sits at that microphone, and else the line shows a guess (`evidence.sourceDoubt`: `other-voice`, `weak-voice`
   or `no-voice`). Any other line gets
   its group's person as a guess (`reviewOnly`), with `evidence.band` `sure` or `check` and `evidence.voiceGroup`.
   A group's prints may come from a second library tier (a confirmed sample of another project, a later meeting, or
   from before the clean-window key); that tier supports guesses only and never teaches the library. `listen` still
   asks one clip at a time in `automatic`. An answer names the lines its clip plays. When the question is about one whole
   voice, the voice's other lines also change: they take the name as a guess. The voice library learns less than that:
   one sample, cut from the sound the clip played. `meetings.voices.wholeVoices` says when the whole voice helps too.
4. Continue with steps 5 to 7 above.

## Hard rules

- Read the WHOLE transcript. A sample misses a speaker who left halfway through.
- Keep the speaker's language, order and turns. Correct terms, names, identifiers and mishearings; do not rewrite style,
  shorten or add content. Keep the original wording and add the meaning next to it (see the marker rule).
- An unresolvable passage is `[nejasné: <raw text>]`. A guessed speaker is `[<name>: NN %]`.
- A name from the source's language model is a guess, not a fact (`origin: "llm"` in Wispr's `meeting.json`), and
  the label with the user's name is never "all of the user": check the microphone channel.
- A worked example with confirmed answers lives in the user's notes vault, because it holds real names. Never commit
  real names, quotes or client data to this repository. Use the example to check a result, not as a shortcut, and never
  give it to a worker you are testing the skill with.
- The tooling never calls a language model. You, the agent running this skill, propose a correction of a misheard
  word from its context and the project's dictionary, and record it with `items add` or as an answer; the user
  confirms the repeated ones through the word questions, the most heard first. The user chooses whether to add
  a confirmed spelling to the dictionary.
- Never write to the source app, ADO, Teams or the vault's git. The user commits the vault.
- Every change is visible in a `diff` block, with `//` lines that give the rule and the score.
- A question about a heard line always has its play link
  (`https://genesis.tools/meetings/play?meeting=<id>&at=<time>`) and its `tools meetings listen <meeting> --item <Q>`
  command, also when you ask it a second time.

## Listening quality and voice evidence

Open Settings → Meetings → Microphone test, or use `tools meetings levels --seconds 60 --stream`.
`await meetings.levels({seconds: 60})` returns the final live reading. It tests the microphone that a recording would
use now, so never a Bluetooth one that no app uses; `warnings` names the one it tests instead. Say something with playback stopped,
then play something while quiet. Missing samples and measured silence have different meanings. A recording's
saved dBFS, microphone share, device names, mute state and calibration are available without a transcript:
`tools meetings evidence <meeting> --levels --json` or `await meetings.levels({meeting: "<meeting>"})`.

`transcript <meeting> --with-suggested --apply-above 70` keeps lower-confidence voices as percentage marks.
`transcript <meeting> --probe-thresholds 50,60,70,80` compares applied and open counts without changing the record.
`°` after a name (md, txt, an export, the polished file's transcript) means no person confirmed it: only the source's
own label or an agent stands behind it. The JSON forms and `lines()` say who in `authority` (`direct`, `agent`,
`derived`, `automatic`, `provider`). Never write such a name down as settled. `global.export.markUnconfirmed false`
turns the mark off.
With `--with-suggested`, proposed terms apply at 70% confidence by default (`term.applyAbove`).
Term and speaker thresholds are global settings in Settings → Meetings. Open Thresholds from a meeting to preview
which proposals change there before saving a setting for all meetings. In the CLI, `tools meetings thresholds <meeting>`
lists the names and current values, as does `await meetings.thresholds({ meeting })`. Run `tools meetings thresholds <meeting> --set <name>=<value> --preview` or `await meetings.thresholds({ meeting, set: { [name]: value }, preview: true })` to
see the changed lines. To save, repeat the CLI command without `--preview` or the REPL call without `preview: true`.

`listen <meeting> --spot-check 20` samples the 50 to 69 percent band without replacement. Comments leave questions
open. `listen --long-stretch-words 50` prepares the long-stretch group; `--group rules|spot-check|long-stretch|words|all`
selects a group. Long stretches split on channel voice-feature changes before naming. The group is retained in rows
JSON. A sample result measures the share changed among answered sample lines, not a known meeting error rate.

`listen --group words` asks the repeated unknown words: one question per word form heard
`global.suggest.words.minOccurrences` times or more (default 2), the most heard first, outside the question budget
and unmarked in the transcript. One answer fixes every place the form is heard (an answer equal to the heard word
keeps it as heard), and the open word questions whose heard word starts with it get the derived spelling as first
choice. The dictionary is never changed silently: a terminal asks yes or no at once (Enter is no); every other door
leaves one dictionary question (`add` or `do not add`) in the same group for the user. `--answer … --learn add`
writes the entry with the answer and `--learn none` keeps it out; an agent may not answer `add`, so relay the user's
own yes. The Undo of the answer (`reopen --token`) takes the entry back while it is unchanged.

Several voices takes ordered people. A confirmed line can keep word-indexed segments and render separate turns.
When you add a question about one line with two voices, give your proposal with it (`"proposed": { "answer": "<A>, then
<B>", "from": "<the words where B starts>" }` in the `question` finding): the user then sees your split as the
suggested choice, not the voice model's pick.
From the command line: `tools meetings listen <meeting> --item Q8 --answer "<A>, then <B>" --split-at-word <n>`, where
`<n>` is the word of the line (the first is 1) that starts the second voice; without it the split falls on a sentence
end. Name each person by the current name (after a rename or a people merge) or by the stored one: the current name is
what the record keeps and every view shows.
The full name of somebody new names that person, "several people" says so on the played lines, and "I cannot tell" skips
the question. One word that names nobody known ("Petr") stays a comment, and `listen` asks once who it is: a known Petr,
or a new person (`--new-person`, REPL: `newPerson: true`). A comment that says "as suggested" beside another answer asks
once which one is meant. Any other unmatched prose remains a comment. The people picker matches accents and name order. Playback
pauses while typing; space pauses and resumes with choices focused. The progress bar marks the asked span and tone.

`listen <meeting> --enrol-voices` explicitly uses an already installed model, calibrated channels and canonical remote
seats. Enrolment uses isolated-call solo windows or confirmed lines and excludes each scored line's own window.
Cosine and margin are evidence, not probabilities. Missing models, quiet audio, incompatible embeddings and ambiguous
scores remain unknown. Ordinary reads never provision models. Preserve raw microphone, isolated call and optional
estimated-clean tracks separately.

### Review a learned voice sample

Choose a scope, then copy the owner's name and the sample's stable `id` from the same row. An attendee may have
no samples yet. In the examples, `project` is `Glasshouse`, `person` is `Mica Vale`, and `id` is
`vs_glasshouse_04`. Substitute your listed values. Use the meeting ID for `meeting`.

| CLI command (after `tools meetings`) | REPL call (await the result) |
| --- | --- |
| `voices --all --json` | `meetings.voices({ scope: "global" })` |
| `voices --project "$project" --json` | `meetings.voices({ scope: "project", project })` |
| `voices --meeting "$meeting" --person "$person" --json` | `meetings.voices.list({ scope: { kind: "meeting", meeting }, person })` |
| `voices samples "$person" --project "$project" --json` | `meetings.voices.samples({ project, person })` |
| `voices quality --project "$project" --person "$person" --json` | `meetings.voices.quality({ project, person })` |
| `voices corrections "$meeting" --json` | `meetings.voices.corrections({ meeting })` |
| `voices corrections "$meeting" --item "$item" --apply "$key" --json` | `meetings.voices.withdraw({ meeting, item, key })` (direct human selection only) |
| `reopen "$meeting" --token "$token" --json` | `meetings.open(meeting).items.reopen({ token })` (the withdrawal's `entry.token`) |
| `voices play "$person" --sample "$id" --no-start --json` | `meetings.voices.sample({ id, person })` |
| `voices play "$person" --sample "$id"` | `meetings.voices.play({ id, person })` |

Compare tentative names when their support changes. Read `changes` and `unavailable` separately. A person can
withdraw one changed suggestion using the current `key`. Agents can compare but cannot apply a withdrawal.
After a change, compare again. The optional `global.speakerLabels.voice.prepareCorrectionDrafts` setting
starts off. A private draft does not publish a repair or confirm a different person.

Match the resolved meeting, track and interval to the sample row. Play it for the owner before choosing a correction.
A quality outlier flags a clip to listen to. The owner decides whether it needs a correction.

| Owner's decision | CLI command (after `tools meetings`) | REPL call (await the result) |
| --- | --- | --- |
| The speaker is Lark Fen. | `voices move "$person" --sample "$id" --to "Lark Fen" --json` | `meetings.voices.move({ id, person, to: { name: "Lark Fen" } })` |
| Two owners are one person (`mergeHints` of `voices --json` lists such pairs, `maybe: true` when one is a single word). | `voices merge "$person" "Lark Fen <lark@example.com>" --yes --json` (the same as `voices rename`) | `meetings.voices.rename({ from, to })` |
| This is the wrong person. | `voices reject "$person" --sample "$id" --reason wrong-person --json` | `meetings.voices.reject({ id, person, reason: "wrong-person" })` |
| Preview forgetting the clip. | `voices remove "$person" --sample "$id" --preview --json` | `meetings.voices.remove({ id, person, preview: true })` |
| Apply that preview. | `voices remove "$person" --sample "$id" --plan-token "$planToken" --json` | `meetings.voices.remove({ id, person, planToken })` |
| Undo the applied correction. | `voices undo "$token" --json` | `meetings.voices.undo({ token })` |
| Who speaks in several meetings and has no name? | `voices unknown --json` | `meetings.voices.unknown()` |
| These two unknown voices are two people. | `voices apart "$id" "$other" --json` | `meetings.voices.apart({ voice: id, from: [other] })` |
| Which names did agents confirm from samples that were corrected later? | `voices recheck --json`, then `voices recheck --apply --json` | `meetings.voices.recheck()`, then `meetings.voices.recheck({ apply: true })` |
| Which lines did answers from before 2026-12-22 name outside the clip of their question? | `items recheck --json`, then `items recheck --apply --json` | `meetings.items.recheck()`, then `meetings.items.recheck({ apply: true })` |
| Undo that recheck of answers. | `items recheck --undo "$token" --json` | `meetings.items.undoRecheck({ token })` |

A correction keeps the guesses that rest on the sample, open and marked (`evidence.note`), until a run compares their
voice again. In a meeting whose voices are not saved that is the next full run. The Undo of an answer that gave a sample does the same
in other meetings. A correction also opens the names that agents confirmed from the voice alone while the person had the sample
(`confirmed: true` in `affected`): they are suggestions again, and the next guess run decides them. So do not confirm a
name because its voice score is high. Confirm it when something else supports it: the words, the attendance, the owner.

A move keeps the ID and blocks the former owner from relearning the source. A `wrong-person` rejection blocks it for
that owner alone. Use the same rejection command with `bad-audio` or `several-voices` to block the source for everyone.
Plain removal lets an eligible backfill learn the clip again. Read the affected IDs and suggestions before applying a
removal. The REPL also accepts `preview: true` on a move or rejection. On a stale preview, list again and get a fresh
`planToken`. To check a rejection, verify the receipt lists the ID you played, then reopen the person's samples and
check that ID is absent. Undo takes the applied receipt's `token` while the correction still owns the changes.
Reopen the list again. The same ID should be back under its original owner and resolve to the same track and interval.

### Follow voice learning jobs

A human speaker answer or individual voice confirmation in a meeting with a project can queue learning after the
decision is saved. Inspect progress (`done` / `total`, current step), added and skipped counts, and any error.

| CLI command (after `tools meetings`) | REPL call (await the result) |
| --- | --- |
| `voices jobs --json` | `meetings.voiceJobs()` |
| `voices jobs --project "$project" --json` | `meetings.voiceJobs({ project })` |
| `voices jobs cancel "$jobId" --json` | `meetings.cancelVoiceJob(jobId)` |
| `voices backfill "$meeting" --json` | `meetings.backfillVoices({ meetings: [meeting] })` |
| `voices apply "$meeting" --json` | `meetings.voices.apply({ meeting })` |
| `voices dedupe --dry-run --json` | `meetings.dedupeVoices({ dryRun: true })` |

Use the job ID from the list to cancel queued or running work. The saved decision and already learned samples survive
cancellation. Explicit backfill retries eligible lines and counts existing samples separately. The service also checks
for unfinished learning when it starts. After learning a new sample, it runs a naming pass for that meeting
`meetings.voices.reproposeDelaySec` (default 1 second) after the last new sample, so names follow the answers while
the user is still answering. Answers within that delay share one pass, and a sample learned while a pass runs brings
exactly one more pass. Review the resulting speaker suggestions in the meeting.

### Playback and seat evidence

`play <meeting> --track <track>` plays one track; `show` lists the tracks. The first voice pass of a meeting embeds every line once and caches
it (172 minutes: about 90 s at normal priority); later passes read the cache in about half a second. Its priority and
worker count are `global.speakerLabels.voice.compute` (`priority: normal` by default, `workers: auto` takes the free
performance cores, at most four).

For seat previews, `global.speakerLabels.voice.seatOppositeShare` sets how many matches on the other side a seat
can tolerate. The stronger side needs at least two independent matches. At the default of 0.1, one microphone
match and ten call matches suggest a remote seat. The range is 0 to 0.5, inclusive. Set it to 0 to require
every match to be on the same side.

The sound is continuous in 60-second files (`global.capture.recorders.native.audio.mode` `session`, the default);
`pieces` records it inside the screen pieces, where sound between two pieces can be missing, and `record status`
explains a fall back. The recorder tries the continuous sound again by itself and says when it is back.

The recorder's microphone follows the call (`global.capture.recorders.native.audio.follow`: `call`, `system`, `off`).
Before you explain a far or missing voice, read which microphone was used: `sources <meeting>` (REPL
`meetings.sources({ meeting })`) and `show <meeting>` name each one with its reason and the stretches where it heard the
person very quietly (`recording.microphones`, `recording.quietSpans`). On a running recording: `r.audio.microphone()` and
`r.on("microphone", callback)`. `global.capture.quietMicrophone` is `notify`, `store` or `off`.

A display with a never-capture window (HazeOver) slows the whole screen for every capture stream on it. `record status`
names such apps and says whether the frames come by screenshot and the system sound through the audio tap; `record cost`
lists them with the measured cost; `record blockers [--quit]` (REPL `meetings.captureBlockers()`,
`meetings.quitCaptureBlockers()`) lists them or quits the allow-listed ones. The setting is
`global.capture.recorders.native.neverCapture`: `action` `fallback` (default), `quit` or `ignore`, `quitApps`, `relaunch`.

The recorded sound (`audio/`, `audio.jsonl` in each meeting folder) is kept for ever by default: the frames go
after `global.capture.retentionDays` (365 days; the screen text in `ocr.jsonl` stays, and so does the picture of a frame whose OCR is missing, failed or blank), but the sound goes only when `global.capture.audioRetentionDays` is set,
that many days after the meeting's newest capture file. While it is unset, the `tools rm` cleanup presets also keep the
recorded sound. Set it when recordings must not stay on disk.

When a source ends a meeting and goes on with it later, its transcript closes the hole and our own tracks do not. A
recording measured before 2026-12-22 then plays our microphone at the wrong seconds after it. `audio clock [<meeting>]
--json` (REPL `meetings.audio.clock({ meeting })`) finds such recordings, and also those where one of our tracks lies more
than 0.1 s beside the source's sound (`moved`). `--apply` (`apply: true`) saves the new clock after a backup. A voice
sample that was cut before still plays the sound that it was cut from. Every other recording stays as it is.

When a source lost a piece of one side in its own sound file, it wrote the final lines of that side minutes too early.
`sources <meeting>` says so. A finish moves them, with the items on them and the sound, before it names lines. `audio lines
[<meeting>] --json` (REPL `meetings.audio.lines({ meeting })`) shows what would move, and `--apply` (`apply: true`) does
only that move, after a backup of the folder.

The kept frames are JPEG until the meeting's OCR is done. Then the watcher encodes them as WebP with
`global.capture.frameCompression.maxKb` (400 KB) as the size target (a frame larger even at the lowest quality stays that
larger WebP) at their own size in pixels, and the rows of `frames.jsonl` and
`ocr.jsonl` name the `.webp` files. By hand: `tools meetings frames compress <meeting>` (`--dry-run` lists what waits
and why), REPL `await meetings.frames.compress({ meetings: [meeting], dryRun: true })`. An OCR read of an encoded frame
finds about 89% of the words the JPEG gave (a lossless copy: 94%), so trust the stored `ocr.jsonl` text over a new read of such a frame.

## Measure room and call attribution

For a meeting with a frozen comparison, `await meetings.measure({ meeting })` returns the baseline and candidate
results, including which held-out lines gained or lost a correct name and whether the room and remote targets passed.
It reads four files from the `room-call/` folder beside the meeting record. To write the same report from the
checkout root, set `bundle` to that folder and `report` to a new output path.

```sh
bun scripts/benchmarks/meetings/room-call.ts --reference "$bundle/reference.json" --holdout "$bundle/holdout.json" \
  --baseline "$bundle/baseline.json" --candidate "$bundle/candidate.json" --out "$report"
```
