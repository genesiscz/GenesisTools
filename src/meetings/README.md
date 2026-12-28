# tools meetings

> **Meetings as one record each: the projects they belong to, the dictionary that polishes their transcripts, and
> the meeting record, recording and review.**

The source-neutral side of meeting transcripts. `tools wisprflow` reads Wispr Flow; this tool keeps what is the same
for every source. The design is the vault note `GenesisTools/2026-11-02-MeetingTranscriptPolish-Design.md`.

## Commands

| Command | What it does |
|---|---|
| `new [title] [--at <time>] [--project <name>]` | Create a meeting record by hand |
| `new --source wisprflow:<id>` | Create it from a source's meeting: title, times, people, the calendar entry |
| `list [--project <name>] [--limit <n>] [--json [--full]]`, `show <meeting> [--json]` | The records, newest first. `list --json` prints one row per meeting (`id`, `title`, `start`, `end`, `project`, `labels`, `sources`, `context`, `items` counts, `recording`); `--full` prints the whole records, as `show --json` prints one. `show` also says how many seconds of sound the recorder lost, per source (`lostSound` in the JSON; a muted or paused stretch is no loss), and which exported and polished files are older than the last change of a speaker's name (`olderExports`): such a file can still show a name that was corrected. REPL: `meetings.show({ meeting })`. `--limit` keeps the newest n, after `--project` |
| `search <words...> [--project <name>] [--person <name>] [--since <date>] [--until <date>] [--limit <n>] [--copies] [--json]` | What was said, across meetings: every line that holds all the words (case and accents do not count; quote a phrase), with names and terms corrected, newest meeting first, each with the command that plays it. It reads local transcripts, writes nothing and keeps no index. Duplicates of a meeting are left out unless `--copies`; one whose original cannot be read is searched in its place. A line without a time is a hit too, with no play command. REPL: `meetings.search(words)` |
| `sources <meeting> [--json]` | What each source of the meeting gave: which one gave the words, and for the words, the channels, the speaking marks, the people and the sound how much of the meeting it covers, or why it covers nothing. It measures nothing and writes nothing. See [What each source gave](#what-each-source-gave) |
| `transcribe <meeting> [--dry-run] [--language <code>] [--provider <name>] [--model <model>] [-y] [--json]` | Write our own recorder's sound down: the transcript of a recording that no other source has. The local model is the default and free. `--dry-run` prints the model, the minutes and the price. See [Our own words](#our-own-words). REPL: `meetings.transcribePreview({ meeting })`, `meetings.transcribe({ meeting })` |
| `summary <meeting> [--json]`, `summary <meeting> --make [-y]` | The saved summary: decisions, asks with their owner, open questions, each with the lines that show it. `--make` asks a model for a new one, after a preview of the cost. See [A summary of a meeting](#a-summary-of-a-meeting). REPL: `meetings.summary({ meeting })`, `.summaryPreview`, `.summaryMake` |
| `set <meeting> --project <name> \| --title <text>` | Change a field |
| `set <meeting> [--unset-seats] [--unset-speaker-labels] [--unset-assignments]` | Clear the specified speaker decisions in one reversible step. Unsetting seats restores the missing value, distinct from an explicitly empty room. Meeting tags stay. Use `journal <meeting>` and `reopen <meeting> --token <token>` for Undo. |
| `link <meeting> wisprflow:<id>` | Attach a source's meeting to an existing record. A source meeting that another record holds is refused with `[source-linked]` and the `merge` command, because two records would split one call. When the call started before the record (a record made when a screen recording started), the record's start becomes the call's, so its times match the transcript |
| `merge <meeting> --into <meeting> [--dry-run] [--json]` | Make two records of one call one: the frames, sound and their rows move into the record that stays, the recording blocks, context, labels, people and history merge, the start is the earlier one, and a generated title (`Meeting 14:29`) gives way to the call's. Both folders are cloned into `~/.genesis-tools/backups/meetings/<YYYY-MM-DD-HHMM>-merge-<meeting>/` first, with a `README.md` of restore steps; the record that goes away moves there, its editor files are made again on the next open, and its open project question is withdrawn. Refused for records of two source meetings, a record with items (decide them first), a record being recorded, and frame names in both |
| `join <meeting> <other> [--dry-run] [--json]` and `join <meeting> --repair [--dry-run] [--json]` | Make two recordings of one meeting (a source split it) one record on the earlier one's clock. The later recording's sound moves into the joined record's folder: its recorder files and `audio.jsonl` lines, its level rows, its measured sound clock as its own entry (`evidence/sound-clock.json` `later[]`, so each recording keeps its correction), and its preserved source recording into `source-audio/`. The record's `audio.sources.<source>` is then one file of the whole meeting on the joined clock (Opus, the gap between the recordings silence), with the original recordings listed as `pieces` at their offsets. A speaker label both recordings use (a source numbers its speakers per recording) reads as `Speaker 1 (2)` on the later recording's lines, items, journal, answers, comments and seats; the part keeps the map in `join.parts[].speakerLabels`, the result names it in `parts[].relabeled`, and a reading of that recording alone (a polished file) uses its own label again. Clips, `play --to` and voice slices cut the original recording that holds a span on its own seconds, so a clip is byte-identical to one cut before the join; a span over the gap is cut from the one file; energy, echo, voice frames, the waveform and `meeting.audio` read the one file. The later folder keeps only `joined-into.json`, which resolves its old id. The join reads each recording once and keeps the joined transcript (both recordings' lines on the joined clock, with the joined line numbering and labels, their evidence and the first recording's clock) as the record's own copy in `source-copy/`, under the meeting id `<first>+<second>`: every later read (`show`, `transcript`, `look`, `play`, `polish build`, the window) reads that copy and asks neither recording's source, so a source that loses one recording loses no line. An edit made in the source after the join does not reach the copy; to take one, restore the backup and join again. A source-audio pass (the watcher, `audio apply`) reads every recording of a joined meeting as kept through its piece and never copies one recording into the joined record's slot. `--repair` also writes that slot again when an earlier build's pass put one recording there (it names what it found; a dry run first), and moves the file of the whole meeting the slot lost into the backup. `--repair` moves the sound of a meeting joined before 2026-11-25 (its later recording's sound still in that recording's folder) the same way, once; before it, a sound read of such a meeting is refused with this command. A join counts a later recording's line addresses (an item's `transcriptLine`, a finding's or a spelling reach's `line`) on the joined transcript and stores each recording's `firstLine` there; a polished file that reads one recording alone counts them back from it. `--repair` moves the addresses that a join before 2026-11-25 left on the later recording's own lines (each checked against the line it names: the item's recording, label and second), reports `lines: { moved, unplaced }` and writes `firstLine`. It moves the same addresses in the decision journal (`decisions.ndjson`: the item snapshots an Undo puts back, the `line` of the findings an `add` saved and of the lines an `assign` named), checked on every run, also on a record repaired before, and reports `journal: { moved, unplaced }`. When a naming pass ran between such a join and the address repair, it judged a later recording's range by the line its stale address named and set some aside for `speaker-eligibility`; `--repair` judges those again, once, with a naming pass planned (never saved) on their own line, makes the ones it keeps suggestions again and reports `retirements: { restored, stayed }`. A dry run judges them only on a meeting that keeps its own copy of the joined transcript; on one without it, the real run judges them after it wrote that copy. A range a person or an agent decided is never touched. `--repair` also writes the joined transcript copy of a meeting joined before the join kept one: it reads each recording first (the copy a recording kept in its old folder answers when the source lost it), so one that cannot be read changes nothing; until then a read of that meeting's transcript is refused with this command. Both clone every folder they touch into `~/.genesis-tools/backups/meetings/` first, with a `README.md`. REPL: `meetings.join`, `meetings.joinRepair` |
| `revisions <meeting> [--json]` | Revision tokens for each part of the Meetings window, so clients can skip unchanged reads. These are change tokens, not saved versions to restore |
| `duplicate <meeting> [--title <text>] [--without-items] [--json]` | Create an independent record under a new id, keeping sources, context, frames and sound. Normal copies retain items and journal tokens, rewrite journal meeting IDs and keep `copiedFrom`; Undo affects the copy only. `--without-items` (alias `--no-items`) starts with zero items, no seats, speaker mappings, voice predictions, previous listening results, comments or decision journal. It keeps the roster, context, dictionary and calibration. Set the same seats on each fresh copy to compare with declared inputs. Output reports the fields kept on a fresh copy and any title suffix omitted from the ID. Copies inherit the project and do not trigger another automatic project-assignment question. Stop an active recording first |
| `word-timings generate <meeting> --from <seconds> --to <seconds> --model <id> [--language <code>] [--json]` | Generate local word timing evidence for a bounded audio range with an already cached timestamp-enabled model; save coverage and provenance for later playback |
| `context add <meeting> [file\|url] [--title] [--note] [--rev <sha>\|--before-meeting]`, `context list`, `context remove` | Reference material. An ordinary file keeps its path. Revision selection saves the full resolved commit and document text in the meeting, so later edits, deletion and duplication retain that version. The two revision flags cannot be combined and require a file |
| `speakers stats <meeting> [--attendance <platform>\|<file>]` | Per label: origin, turns, spoken time, spans, with hints. A span joins turns up to `--gap` apart (2 minutes): it says when the label was there. `--json` also lists each turn by itself as `talk`, which the Meetings window draws as the talk-time lanes |
| `speakers rename <meeting> <label> <name>` | Rename a label for this meeting |
| `people [query] [--meeting <meeting> [--at <time>]] [--limit <n>] [--hidden] [--json]` | The people directory: everyone the meetings, the projects, Contacts and the people book name, one row per person, matched with case and accents ignored and ranked (see [People](#people)). `--json` prints `{ query, people, total, sources }`; a source that is off or refused says why in `sources` |
| `people add <name> [--email <address>] [--note <text>]`, `people hide <person> [--show]` | Add a person to the people book, or give one it has an email or a note; hide a person from every list, or show them again |
| `people merge <a> <b> [--name <name>] [--yes]`, `people unmerge <token>` | Show two people as one. Without `--yes` it prints the meetings that name either of them and the speaker labels renamed to them, and writes nothing; with `--yes` it writes the merge and prints its token, which `unmerge` takes. No meeting record changes |
| `people assign <meeting> <person> --from <time> [--to <time>] [--label <label>] [--line <time[#index]>]… [--plan]`, `people unassign <meeting> <token>` | Give lines of one meeting to a person without renaming the whole label: a stretch (one label's lines with `--label`, every voice's without it) or single lines by their start. The corrected transcript, `show` and `speakers stats` show them as that person. `--plan` prints what it would give and the other stretches it may reach, and saves nothing. `unassign` undoes it by the token it printed. REPL: `meeting.speakers.assign(person, ["12:34"])` for single lines. `people assign <meeting> --several --line <time>` names nobody and says that several people speak on the line: it shows `[nejasné: several voices]` (REPL: `meeting.speakers.several(["12:34"])`) |
| `evidence <meeting> [--attendance <platform>\|<file>] [--files] [--json]` | Which voice each label's lines are: audio channel and the platform's speaking indicator, plus the volume check (`--format json`, or its short form `--json`: one row per line). A warning names each part of the recording where the recorder's channel segments ran early or late and were moved back to the clock of the sound; `--json` lists them in `segmentShifts` (with `toShiftSec` where the offset grew, because the recorder lost sound) |
| `suggest <meeting> [--rules speakers,evidence,terms] [--attendance <platform>\|<file>] [--attendance-id <threadId>]` | Run the rules and add what they find as suggested items. A second run adds no item it already made and no question while the meeting has `questionCap` open. It first retires (rejects, with `evidence.retired`) the suggested words that a dictionary entry or the slang rule settles now, and the questions that decided only them. The speaking indicator gaps it finds are one warning (their count and the longest one); `--verbose` lists each, and `evidence --raw` keeps them as `meeting.indicatorGaps` |
| `items <meeting> [--status …] [--kind …] [--format table\|json\|tsv]` | The items with status, confidence and rules. A terminal gets the table; a pipe gets tsv (a header, then one row per item: `id q kind status conf what rules`, with the full text and no padding); `--json` is `--format json`. `seats` and `voices preview` take the same `--format` and print JSON in a pipe. REPL: `meeting.items.list()`, `meetings.seats()`, `meetings.voices.preview()` |
| `rows <meeting> [--all] [--json]` | The review rows, as the Meetings window shows them: questions first in the order `listen` asks (priority, then time), then the other items by time; a decided row keeps its place. Each row has its question as parts (who, what was said, when, what it asks, what it settles, the reason), its choices with their role (suggested, presumed, candidate, heard, earlier answer, none of these, several voices, skip) and the engine's confidence where it has one, its edit kind, what it needs, its sources and who decided it last. Open questions below `playback.listen.minPriority` are counted, and `--all` shows them. `--json` prints `{ meeting, rows, hidden }` (REPL: `meetings.open(id).items.rows()`; the Meetings service: `meeting.rows`) |
| `confirm <meeting> <ids…> [--speaker <name>] [--proposed <text>] [--reason <text>] [--json]`, `--min-confidence 0.9` | Confirm items; a range nobody named needs `--speaker`. An item confirmed already is left as it is (`needs: "nothing"` in `--json`, exit 0), so its first Undo token still works; a skip that needs a value or an answer exits 1. `--reason` is kept in the decision journal and on each item it decided. `--json` prints `{ decided, token, skipped, entry }`; `entry` is the journal entry, with who decided (the actor), the reason and every item before and after |
| `reject <meeting> <ids…> [--reason <text>] [--json]`, `--min-confidence 0.9` | Reject items; they are never suggested again. `--json` prints `{ decided, token, skipped, entry }`, as `confirm --json` does; the token is what `reopen --token` takes |
| `decide <meeting> --action '<json>' [--reason <text>] [--plan] [--json]` | Plan or apply any typed journal action, including respell, assign and scoped/replacement answers, through the service or the same in-process adapter. `--plan` writes nothing. Applying refuses a decision already made by another caller. |
| `journal <meeting> [--item i42\|Q12] [--limit <n>] [--json]` | Who decided what in the meeting, when and why, newest first: one entry per decision (a person in the window, a person in `listen`, a person at the command line, an agent with its harness and session, a rule), with its reason and the items it changed. An Undo names the entry it undid. Comments sent to the listening agent are entries too (kind `comment`). `--json` prints `{ meeting, entries }` |
| `jobs [list] [--meeting <m>] [--active] [--json]`, `jobs show\|log\|follow\|cancel <job>`, `jobs start <meeting> [--follow] [--on-power]` | What the engine does by itself after a recording (see "After a recording"): each job, why it waits, its step and what it said. `--on-power` is for many meetings at once: such a job runs only on power and after every other job. `follow` prints the lines live and exits 0 when the job is done, 1 when it failed or was cancelled. `<job>` is an id, a unique start of it, or a meeting id. REPL: `meetings.jobs.list/show/log/start/cancel` |
| `jobs settings [--project <name>] [--json]`, `jobs set <key> [value] [--clear] [--project <name>]` | Read or save `engine.afterRecording` (`guess`, `off`), `sources.recorder.words.afterRecording` or `ownWords` (`when-missing`, `off`; one value for every meeting, so not with `--project`), `engine.afterAnswers` (`guess`, `off`), `engine.otherMeetings` (`guess`, `off`), `engine.onBattery` (`wait`, `run`), `engine.afterFinish` (`off`, `summary`) `meetings.voices.witnesses` or `witnesses` (`teach`, `name`, `off`; one value for every meeting) and `meetings.voices.unknown` or `unknown` (`once`, `each`; one value for every meeting), for every project or for one. REPL: `meetings.jobs.settings`, `meetings.jobs.set` |
| `serve [--detach] [--status] [--stop] [--no-idle]` | The Meetings service: the one owner of the meetings store while it runs, which the window, the CLI and agents reach over `<genesis-tools>/meetings-service/service.sock` (`service.json` beside it names its pid and checkout). A command finds it by itself and answers in its own process when none runs, with the same output. It exits after 10 minutes with no connection and when its code changes. `--stop` stops it (none running is no failure). The settings page's library is on it too: `projects.add`, `projects.rename`, `projects.remove`, `projects.labels`, `projects.unpair`, `projects.preview`, `dictionary.show`, `dictionary.add`, `dictionary.remove`, `dictionary.test` and `config.edit`, which `projects`, `dictionary` and `config edit` call with the same output |
| `reopen <meeting> --actor agent --since <time> [--plan] [--json]` | Preview with `--plan` first. The command undoes active agent journal decisions since an inclusive date, timestamp or local time, newest first. It skips copied history, prior Undo entries, comments and library corrections. It cannot rewind unjournaled model runs. Each token commits separately. A concurrent change can stop the sequence. |
| `reopen <meeting> <ids…> [--token <token>] [--reason <text>] [--json]` | Put confirmed or rejected items back to suggested (the Undo of confirm and reject). `--token` undoes one decision, by the token that `confirm --json` or `reject --json` printed; when another decision changed one of its items since, it is refused with `[item-changed]`. A question is reopened only by `listen`, and a confirm's line in the corrections ledger stays |
| `diff <left> <right> [--reference <meeting-or-levels.json>] [--json]` | Compare saved transcripts with suggestions enabled, on matching source revisions only. Each source row keeps its zero-based index through removals and splits. Only a single applied or confirmed speaker counts as supported. A levels file is an ordered array of `{i, level}` with a name or `null`. Its indices alone cannot verify the recording or speaker. |
| `transcript <meeting> [--format md\|txt\|json\|srt\|vtt] [--json] [--with-suggested] [--timestamps] [--play-links] [--no-frontmatter] [--no-dictionary]` | The transcript with renames, confirmed items and the dictionary. `--json` is the short form of `--format json`. `--timestamps` shows the start time of each paragraph; `--play-links` (md) links each start time to its moment through the router preset `meetings-play`, and implies `--timestamps`; `--no-frontmatter` (md) leaves out the front matter; `--no-dictionary` does not apply the dictionary. In md an expansion and a term's `meaning` (first mention) are a `<sup>`; txt, srt and vtt keep them in parentheses. An open question shows as `[nejasné: "<raw>"; 1) … 2) …]` (`languages.<global.language>.render.unclearLabel`); `--with-suggested` includes suggestions, but a range owned by an open speaker question remains a guess `[Name: NN %]` at every confidence until answered or confirmed. Without that flag, question choices carry no borrowed range confidence. A term proposal that is already a complete unclear mark is rendered once. Each applied item that did not change the transcript is a warning (`i42 did not apply: no "X" at 37:43`, `… 2 lines start at 37:43`, `… i41 changed "X" first`). In md the front matter's `speakers` maps each named person after the corrections to their line count; `guesses` (only when there are any) maps each person a guess `[Name: NN %]` names to the count of lines shown as that guess, so a guess is never listed as a named person; `unattributed` holds the source labels nobody named. A file exported before 2026-11-24 has no `guesses` and lists each guess mark under `speakers` as if it were a person. In md and txt, `°` after a name says that no person confirmed it (the source's own label, or an agent's confirmation), and one line explains the mark; JSON lines carry `authority`. `global.export.markUnconfirmed` (default `true`) turns it off, for `export` too |
| `record start [--meeting <ref> \| --source wisprflow:<id> \| --title <text>] [--project] [--display all\|follow-focus\|main\|<index>]` | Record the screen: a frame when it changes, OCR per frame; creates the meeting (with the calendar event around now) unless one is named |
| `record pause`, `record resume`, `record stop`, `record status` | Control the running recording over its socket; stop answers after the last frames, the summary and the collect, and lists the frames per display in status |
| `record mark <label>` | A marker at this moment of the running recording (REPL: `meetings.open(id).mark(label)`): the record keeps it, and the meeting's `recording.json` lists it at its movie time, so the editor shows it |
| `record start --audio mic,system`, `record mute\|unmute <source>`, `record set [--active-fps] [--idle-fps] [--threshold] [--max-long-side] [--ocr\|--no-ocr] [--ocr-languages en-US,cs-CZ] [--ocr-min-chars N]` | Sound beside the frames (`.m4a` in `audio/`, listed in `audio.jsonl`), a muted source (silence in its file), live settings: the values the REPL's `meeting.setSettings()` takes, checked by the same schema |
| `record display list\|add <id>\|remove <id>\|switch <id>\|mode <policy>` | Which displays the running recording records; a change applies at once |
| `screen <meeting> --at 1:23:50 [--window 30s]` | The OCR text of each recorded screen around a transcript time |
| `screen <meeting> [--at <time>] --boxes [--match <text>] [--level block\|line] --out <dir>` | The OCR boxes of those frames in frame pixels: the ones holding `--match`, or without it the ones that changed since the display's frame before, drawn numbered on each frame (`<frame>.boxes.png`) with a PNG crop of each (`<frame>.<n>.png`). `--match` without `--at` searches every frame (`--limit 5`). REPL: `meetings.open(id).screen({ at, match, boxes: { outDir } })`, and `editorProject()` makes the recording an editor project (`tools recorder proxy <meeting>` does the same) |
| `ocr <meeting> [--follow] [--retry-failed] [--reread-empty-since <time>] [--json]` | Read the screen text of the meeting's kept frames that have no `ocr.jsonl` row yet (the recorder starts it with `--follow`, and the watcher starts it again for a recent meeting with frames left). `--retry-failed` reads the rows marked `failed` again, `--reread-empty-since 15:56` (local time of the meeting's day, or a full date) the rows with no text from then on; both rewrite `ocr.jsonl` in place, in its order |
| `frames compress [meetings...] [--due] [--all] [--dry-run] [--jobs <n>] [--background] [--json]` | Encode the JPEG frames of meetings as WebP with `capture.frameCompression.maxKb` (400) as the size target (a frame over it even at the lowest quality is installed anyway and counted), each at its own size in pixels, point the rows of `frames.jsonl`, `ocr.jsonl` and `recording.json` at them, and remove the JPEGs. A meeting is taken only once its recorder stopped, every kept frame has its OCR row and no failed read has a try left; `--due` also waits `capture.frameCompression.afterMinutes` (60), `--all` does not. `--dry-run` lists each meeting's frames and why one waits. The watcher starts this by itself with `--due --background`. REPL: `meetings.frames.compress({ meetings, due, dryRun })` |
| `screen-note <meeting> [--out <note.md>]` | Write the screen OCR as a note: one section per frame whose text changed on its display, with its picture and its text (default `<meeting folder>/<id>.ScreenOCR.md`). Each picture is an APFS clone in `<note name>.frames/` beside the note (no extra disk space; a plain copy where the volume cannot clone, and the log says so), linked by a relative path, so Genesis Markdown shows it in a vault note. A second run adds nothing, and an `--out` that is another note is refused |
| `autostart on\|off\|status [--source wisprflow\|recorder]` | Record whenever Wispr Flow records a meeting (the default source) or whenever a call runs in Teams or Google Meet (`recorder`). Both are off by default |
| `watch [--once]` | The watcher behind autostart and "ask each time"; the daemon starts it at login when autostart is on or a project question waits |
| `attendance <meeting> [--from <platform>\|<file>]` | Store who was in the call and when, and the sections derived from it (one per join or leave); suggest, speakers stats and evidence read them when no `--attendance` is given. A file is read in a platform's export format: `teams:<file>` names it, a bare path is read in the meeting's platform's format, else in the one format its text fits (Teams: `tools ms-teams meetings attendance --json` output). Second 0 is the source's transcript clock. A Teams call that lists its people without join or leave times (its call-ended message) counts them present for the whole call, and the note says how many. A Teams meeting whose title finds no call gets the one call that started within 10 minutes of it, and the note says so. A fresh home needs `tools ms-teams sync` first |
| `queue [--project <p> \| --all] [--limit <n>] [--json]` | The open speaker questions of every meeting, the one whose answer reaches the most open lines first. `LINES` counts the open lines that one answer decides or gives a name, in every meeting where the same voice speaks; such a voice is one question. It reads local records and writes nothing. REPL: `meetings.queue({ project, limit })`. The Meetings window shows the same list under "Open questions" (⌘4), also for one project; a click opens the meeting at that question. "Open questions in the sidebar" in the window settings hides the entry. [ADR 0136](../../docs/adr/0136-meetings-one-queue-of-questions-over-all-meetings.md) |
| `listen --queue [--project <p>] [--limit <n>]` | Answer that queue by ear, one question after another, from meeting to meeting. Each answer is saved in its own meeting, as `listen <meeting>` saves it. Esc undoes the answer before, also in another meeting. Only a person answers here: an agent is refused, and it relays an answer from chat with `listen <meeting> --item <Q> --answer <text>` |
| `listen <meeting> [--item Q12] [--reason <text>]` | Answer the open questions by ear, one at a time. A speaker question whose lines all got a confirmed name since it was asked is left out (an undo of the name brings it back). Each range is cut with ffmpeg (padding `playback.listen.padBeforeSec` before it and `padAfterSec` after it, asked once on the first run for both sides), with a short tone just before the asked words (`playback.listen.tone`: `enabled`, `leadSec`, and its `sound`: a sine `{ hz, sec, volume }`, a preset `{ preset, volume? }` or a sound file `{ file, volume }`, see "The tone's sound"), and played `delaySec` (2) after the question shows, then again after each `repeat.gapSec` (1) pause until the question is answered (`repeat.enabled`, on by default), also while a "Something else…" answer is typed. A word question shows the line its heard words are in, with the words marked and the lines before and after it. When the round already answered the same heard words at another time, that answer is the first choice and the question says when it was given. A speaker question shows each name's score beside it (`72 %`, see "Speaker candidate scores"); a name without one shows none. Esc goes back one step: from the comment to the choices, from the choices to the previous question, whose answer is undone. "Enough for now", or Esc on the first question, ends the round; the next `listen` goes on from there. Undo reverts only what that answer changed, so an item added meanwhile stays. `--item Q12` (or `12`, or the id `i42`) asks only that question and, after "Several voices", its parts. `--item Q12 --answer "<text>"` answers without audio, in a round of its own, or inside the round a person is listening to. `--reason` is kept in the decision journal with each answer |
| `listen <meeting> --confirm-relayed Q1 Q2` | Check saved chat answers. The confirmation window records only ticked answers. A retry recovers an interrupted save or asks for the remaining rows. An agent's new answers from the same session and meeting can share a waiting window. Adjust the ten-second delay with `tools genesis-tools config set person.relay '{"batchSeconds":5}'` (0 to 20 seconds). A superseded window may stay visible until its deadline. Its buttons can no longer confirm the old answer. |
| `listen <meeting> --subscribe-answers [--follow] [--from-start] [--timeout 120]` | For an agent: prints the running round's events as JSON lines (`round-start`, `answered`, `skipped`, `split`, `reopened`, `round-end`) while the person answers, from `questions.ndjson` in the meeting folder, and exits 0 at the round's end (an aborted round when the listener is gone), 2 on the timeout in minutes. `--follow` stays up across rounds (the Meetings window answers one question per round) and exits 0 when a round ends with no open question. `--with-comments` adds the comments the person sends from the window to the same stream: one line per comment with `"type": "comment"` (`id`, `text`, `quote`, the transcript `target`, the journal `token`), and every answer line then starts with `"type": "answer"`. Without the flag the stream is unchanged. While it runs, the window names it as the listener a send reaches. An `answered` line names the items it confirmed or rejected in `decided`; `settled` lists the other questions the same answer closed. Run it under a Monitor, so each answer wakes the agent |
| `listen <meeting> --clip-out <dir> [--item Q12] [--json]` | For an agent or a test: cuts each open question's clip (only `--item`'s with it) into `<dir>/<Q12>.wav`, the same clip and tone the terminal plays, and prints one line per clip (`--json`: `[{ question, id, clip, fromSec, toSec, padSec, padAfterSec?, toneAtSec }]`; `padSec` is the pad before the range, `padAfterSec` the pad after it when the two differ). It plays nothing, starts no round and changes nothing; without saved pads it uses 5 s on both sides instead of asking |
| `items add <meeting> --kind speaker-range --from 38:12 --to 38:20 --label "<raw label>" --speaker <name> --confidence 0.85 --reason "…"` | Store an agent's finding (rule `agent`, the reason in `evidence.reason`); it stays suggested until a person confirms it |
| `items add <meeting> --kind term --at 1:02 --heard <words> [--proposed <spelling>] --confidence 0.4 --reason "…"` | The same for a term; without `--proposed` it is asked as free text when it matters |
| `items add <meeting> --listen --from 37:43 --to 37:51 --question "…" [--choices "A,B"] [--decides i7] [--priority 2]` | Add a question of your own for `listen`; `--priority` is on the scale suggest scores its own questions with (below), and one under `playback.listen.minPriority` (0.5) is asked only with `--item` |
| `items add <meeting> --from-file findings.json [--allow-duplicates]` | Equal open findings retain their existing IDs; replaying the same batch adds nothing and names the retained items. Batch refs resolve to those IDs. Confirmed/rejected history does not suppress a new finding. `--allow-duplicates` deliberately appends equal findings. A batch in one write: an array (or `{ "findings": [...] }`) of objects with the flags' names (`kind`, `from`, `to`, `at`, `label`, `speaker`, `heard`, `proposed`, `scope`, `joined`, `question`, `choices`, `decides`, `priority`, `confidence`, `reason`), plus `meaning` or `quote` on a term, and `line` (the line's index, as an `items add` warning names it) on a join, a term or a speaker-range whose `from` and `to` are that second, when two lines start in one second (a `line` on a speaker-range wider than one second narrows nothing: the range still applies to every line of its label in it, as a suggested stretch that keeps its first line's index always did, and `items add` warns about it); times as seconds or "37:43". Kinds: `speaker-range`, `label` (`label`, `from`, `to`, `"meaningless": true`, `reason`: the label tracks no one person in that stretch, so its lines there count as unlabeled for the rules and render as `[nejasné: "<label>"]` unless a range or join gives them a voice), `join`, `term`, `question`. A finding may carry a `ref`, and a question's `decides` may list the refs of its own batch: they become the new ids. A `speaker-range` that a question of the same batch decides may leave out `speaker`: the answer names the voice. A term's `proposed` fixes the words everywhere unless `"scope": "line"`. One bad entry adds nothing. Each join and each term bound to a line is anchored to its line (`evidence.transcriptLine`); a time where no line, or two lines, start is a warning, and so is each new item that would not apply |
| `items add <meeting> --from-file findings.json --plan` | Preview each finding independently through the shared transcript-corrections pipeline: affected line indices (zero based), each line's first eight words, status and warnings. Requires a local transcript, with no remote fallback. Writes no meeting, history, journal or project question |
| `items recheck [<meeting>] [--apply] [--undo <token>] [--json]` | Find what answers from before 2026-12-22 named outside the clip of their question, in one meeting or in all; `--apply` makes those lines guesses again after a backup and prints the undo command. See [below](#answers-from-before-this-rule) |
| `items from-decisions <meeting> --file decisions.json [--plan]` | One decisions file for a speaker pass: an array (or `{ "decisions": [...] }`) of `{ "idx", "speaker", "confidence", "reason" }`, one per line, where `idx` is the zero-based transcript line index `evidence` prints and `speaker` a person of the meeting (a participant, a seat or a named label) by full name in any case or by the initial a legend prints, or `"?"` for nobody in particular. A line decided to its label's own person adds nothing. The next lines of one label (lines of other labels between them do not count) with one speaker and one reason become one `speaker-range` from the first line's start to the last line's start, at the lowest confidence; a line that shares its start second with another line gets a range of its own with `line`; `"?"` lines become a `label` finding with `"meaningless": true`. An unknown name (the refusal lists the known people and their initials), a line decided twice or an index past the transcript adds nothing. `--plan` prints the plan `items add --plan` prints for those findings and writes nothing; without it they are added as `items add` adds them. REPL: `meeting.items.fromDecisions({ decisions, dryRun })` |
| `evidence <meeting> --raw [--source-copy] [--word-check hunspell\|hunspell-cc0\|macos\|off]` | `--source-copy` requires the saved transcript, reads saved source evidence and skips the provider dictionary. The local project dictionary and requested attendance or audio checks still apply. The facts per line as JSON for an agent: label, text, channel, speaking, muted, present, the people, the silent call stretches (`meeting.callSilent`), the term part and the summary; no rule and no confidence. Uses cached energy or measures the preserved stereo recording in temporary storage. `new`, `link` and `record stop` collect the platform and attendance facts and calibrate the channel energy, and `suggest` does both when they are missing; neither step has a command of its own |
| `evidence <meeting> --format tsv [--with-voices] [--from <t>] [--to <t>]` | The line table for a speaker pass: a `# legend` line (each code, the person or label it names, the seat, `self`, the person a label is named as), a header, then one row per transcript line: `idx` (the zero-based line index `items from-decisions` takes), `t` (the line's start), `label`, `mic` (microphone share 0..100, empty when no audio covers the line), `spk` (who the speaking indicator showed, `+` joined, `?` unknown), `voice` (the best voice and its score from `voices preview`, joined by line index; `~` and a name when the line's own sound names nobody and the last speakers pass named its whole voice; `?` with a short code when nobody is named, such as `?short`, which the legend line explains; `-` no verdict), `next` (the runner-up) and the full text. The people's codes are the initials `items from-decisions` reads back. `--with-voices` measures the voices first, as `voices preview` does; without it every voice cell is `-`. Reads only. REPL: `meeting.lineTable({ from?, to?, withVoices? })` |
| `pack <meeting> --out <dir> [--chunk-chars 25000] [--no-voices] [--json]` | The line table with its voices in `lines-<n>.tsv` chunks, each with the legend and the header, cut at the last change of label within the size (else the first one up to 120 %, else at the size), and `facts.md`: the seats, each person's stays with their join and leave sources, the absent people, the channel layout and devices, the indicator gaps, the legend, the voice codes and the lines per label. A pack prints the hour and the minute only where they change (`:37`), and the runner-up only when it is at most 15 points behind or nobody is named. Writes into a new or empty folder only, and nothing into the meeting. REPL: `meeting.pack({ out, chunkChars?, voices? })` |
| `schema [evidence\|items\|suggest\|rows\|voices-preview\|seats\|show] [--format ts\|json-schema]` | The declared types of a command's JSON output, from the source types (`src/meetings/lib/output-types.ts`), never inferred: TypeScript declarations with each named part (`Line`, `Person`, `Stay`, `Item`, …) once, or JSON Schema. Without a name, the names and the commands they describe. The command tests check that each command's printed JSON has no key its declared type lacks. REPL: `meetings.schema({ name?, format? })` |
| `play <meeting> [time] \| --at 1:23:50 [--before 5] [--track <kind>] [--player vlc\|ffplay] [--json] [--no-start]` | Play the meeting's audio from a moment in VLC (`playback.player`, ffplay as fallback), to hear a voice before `confirm`. The track is the best one of the line's seat (`--track` names one). A file with one channel opens itself at that second, so the player shows the real file. A native recording is 60 s pieces, and the play goes on through the track's later pieces to its end: VLC gets them as a playlist, each piece from its own second (`:start-time`), and ffplay reads them from a concat list in the clip cache (`<genesis-tools>/meetings-cache/moments/<meeting>/run-<track>-<key>.ffconcat`, one per run, written when the play starts and removed by the cache trim a day later). The pieces play back to back: the time between two pieces (nothing was recorded) is skipped, an overlap plays once, and a muted or lost span plays as the silence the file holds. The track is the one heard at the asked time; a later span that was not heard never switches it. One channel of a stereo source plays in place in ffplay (`-af pan=mono\|c0=c<n>`), with no cut. VLC plays a cached WAV containing only the selected channel through the end. Preparing a long WAV takes additional time and disk space. When a resumed recording switches channel order, either player uses a cut made from the correct channel of each piece. Add `--at <time> --to <time> --track source-mic --clip` for a microphone WAV without playback. Use `--save` instead of `--clip` to keep that excerpt in Context. No player reads a pipe. With `--to`, `--track` plays that range of the original track as a WAV cut into the clip cache; a range over a native recording's piece boundary joins the pieces it covers, and a muted or lost span in it plays as silence. `--player` picks the player for one call and is refused when it is not installed (never replaced by another). `--json` prints `{ track, path, channel?, fileFromSec, fileToSec, clock, fromSec, audioPath, startSec, cut, cutParts?, parts, list?, player, argv, pid }` after the player started: `fromSec` is the transcript second the play starts at, `audioPath` and `startSec` are the first file the player opens and its second, `cut` says that file is a WAV cut from `path` (`cutParts`: from that many of the first `parts`, joined), `parts` lists every file the play goes through with its seconds (`{ path, channel?, fileFromSec, fileToSec }`), and `list` is ffplay's concat list (`{ path, text }`); the Meetings window starts ffplay this way (`-nodisp -autoexit`, no window) and pauses, resumes and stops it through `pid`. `--no-start` resolves the file, the start and the player. It writes nothing and returns no `pid`. If playback would create a WAV, `cut` is false and the future `audioPath` and `cutParts` are under `plannedCut`. For an existing playable file, `audioPath` stays at the top level. The node-repl `meetings` toolset plays the same way: `meetings.play({ meeting, atSec, toSec?, beforeSec?, track?, player?, start? })` returns this object, and `start: false` is `--no-start`. A time more than 30 s after the end of the last speech the source keeps (its speech segments) is refused with that speech's time. A native recording takes that end from its source too: the recorder's pieces hold sound, not speech, and run on as long as the recorder did, so they never move it. A meeting with no source, or a source that keeps no segments, has no bound. Errors exit 1 with the sentence on stderr |
| `play <meeting> --item Q12\|i42 \| --at 1:49:48 [--to 1:50:02] \| --target '<json>' [--clip] [--no-start] [--tone <sound>] [--json]` | The Moment of a target: the bounded clip `listen` would play, with its pads and the tone before the asked spot (`playback.listen.padBeforeSec`, `padAfterSec`, `playback.listen.tone`). `--tone` plays this call with another tone: a preset's name (`soft`, `tink`), a sound file's path, or a tone setting as JSON (`{"hz":440,"sec":0.2}`), and it sounds even when `playback.listen.tone.enabled` is off; it needs a Moment, so `--at` alone refuses it. `--item` takes an item id or a question's number, `--at` with `--to` a range, `--at` with `--clip` a time (the rest of its line, 4 to 15 s), and `--target` any target as JSON: `{"kind":"item","id":"Q12"}`, `{"kind":"time","atSec":90}`, `{"kind":"range","fromSec":60,"toSec":75}`, `{"kind":"selection","from":{"atSec":60,"fraction":0.5},"to":{"atSec":70}}` (words picked in the transcript: a line's start and how far into its text) or `{"kind":"stretch","atSec":600}` (one speaker's turn, `speaker` to pick whose). `--clip` cuts it into the clip cache, `<genesis-tools>/meetings-cache/moments/<meeting>/<label>-<key>.wav` (at most 500 MB; the clips used longest ago go first, and the same Moment of the same recording is cut once), and plays nothing; `--no-start` only plans it, and exits 1 with the plan's code as the lead (`[no-audio]`, `[no-ffmpeg]`, `[recording]`) when the Moment cannot play on this Mac now, which is how a request window dims its Play button; without either the clip plays once in `playback.listen.player`. `--json` prints the Moment: `{ meeting, target, label, fromSec, toSec, padSec, padAfterSec?, startSec, endSec, spotSec, tone?: { atSec, sound: { hz, sec, volume, file?, preset? } }, delaySec, repeatGapSec?, screen?: [{ file, path, at, meetingSec, displayId? }], path?, player?, pid? }`; `screen` names the frame on each display at the spot when the screen was recorded then. A target the meeting does not have exits 1 with `[unknown-item]`, `[no-time]`, `[bad-range]`, `[unknown-line]`, `[no-speech]` or `[past-the-end]` leading the sentence |
| `projects list` | The known projects, with their dictionary size, labels and match rules (`--json`) |
| `projects add <name>` | Add a known project |
| `projects rename <name> <new-name> [--json]` | Rename a project everywhere it is named: its block (dictionary, labels, match rules, export folder), its source folder pairings and the project of its meetings. Refused when the new name is taken |
| `projects remove <name> [--unassign] [--json]` | Remove a project; its block and pairings go into `~/.genesis-tools/backups/meetings/<time>-project-<name>.json` first. Refused while meetings have it, unless `--unassign` leaves them without a project |
| `projects restore <backup> [--json]` | Undo a removal from the backup file it printed: the block, its source pairings (a pairing made again since stays) and the project of the meetings it left without one (a meeting given another project since keeps it). Refused while a project of that name exists; only a file in the removal backups folder is read |
| `projects labels <name> [--add <label...>] [--remove <label...>]` | The labels a meeting of the project can carry ("Checkout 2.0") |
| `projects pair <name> --person "Name <email>"...` | Pair people with a project by hand; a later meeting with them proposes it |
| `projects unpair --entry <id>` / `projects unpair <name> --person <who>` | Remove the pairings one calendar entry made (a person another source pairs stays), or one person from a project |
| `projects people [name] [--json]` | The paired people of each project, with the sources that paired them |
| `set <meeting> --label <text...> --unlabel <text...>` | Add or remove a meeting's labels; a new label joins the project's labels |
| `assign proposals <meeting> [--json]` | The ranked project proposals of a meeting and why, the overlapping calendar entries and the folder step; reads only |
| `assign ask <meeting> [--force]` | Post the meeting's project question to the decision inbox now |
| `assign apply <meeting> --project <name>\|--none [--label <text...>] [--entry <id>] [--pair-folder]` | Apply an answer without the inbox |
| `assign sweep [--json]` | One "ask each time" pass, as the watcher runs it |
| `dictionary show [--project <name>]` | The merged dictionary: global, then the project (`--json`) |
| `dictionary add <value> [substitution] --type fix\|abbr\|term\|keep [--case-sensitive] [--project <name>] [--replace <value>] [--if-absent]` | Add or replace an entry; a new project name is added to the known projects. `--replace <value>` renames: the entry replaces the one with that value in one write, and a refused entry keeps the old one. `--if-absent` only adds: an entry with that value in the level stays as it is, and the command exits 1 with `[dictionary-exists]` (an Undo needs this) |
| `dictionary suggest [--project <name>] [--apply 1,3\|all]` | Entries proposed from the source's own dictionary (Wispr Flow) and from corrections confirmed twice |
| `dictionary expansion every\|first\|off [--project <name>]` | How abbreviations expand |
| `dictionary remove <value> [--project <name>]` | Remove an entry |
| `dictionary test "<phrase>" [--project <name>] [--json]` | The phrase after the dictionary, with each entry that fired and the words close to a term; reads only |
| `overview [--days 14] [--json]` | The recent meetings by day with their badges (no project, open questions, unclear speakers, recording only, transcript only, suggestions at or above `global.suggest.applyAbove`) and the meetings that wait for you; the Meetings window reads it |
| `projects preview [--draft <json>] [--limit 20] [--json]` | Which project each recent meeting matches by the saved rules, and with a draft (`{"work":{"titleWords":["sync"],"calendars":[],"folders":{"wisprflow":[]}}}`); reads only |
| `screen <meeting> --timeline [--all] [--json]` | Every frame in time order with the OCR lines that changed since the display's earlier frame, in frame pixels |
| `screen <meeting> --timeline --frame <file> [--json]` | One frame of that timeline (its file as the timeline names it), with its changed lines and every line |
| `record cost [--json]` | The CPU each capture choice costs: 368.6 ms per kept frame (the meetings-ocr bench) and the newest recording's frame rate; then the never-capture windows read now (no recording needed), what they cost the screen and what `capture.recorders.native.neverCapture.action` does about them |
| `sources check [<meeting>] [--since <date>] [--json]` | Whether the speakers that our own recorder read from the call window can be believed, for one recording or for all since a day. See [Can our own speaker marks be believed](#can-our-own-speaker-marks-be-believed). REPL: `meetings.sourcesCheck({ since })` |
| `call-window [--seconds <n>] [--dump <file>] [--pid <n>] [--json]` | Who speaks, who is muted and who is in the running call, as its window shows it now, and why when that cannot be read. It saves nothing. `--seconds` reads once a second and prints each change and the class names that came and went. `--dump` writes the shape of the window with names and other private words replaced, for a test |
| `record blockers [--quit] [--json]` | The apps that keep a never-capture window on a display (name, bundle id, displays, whether the allow list holds it). `--quit` quits the allow-listed ones now and prints what it quit and what stayed; an app outside `capture.recorders.native.neverCapture.quitApps` is never quit. Exits 1 when the recorder cannot list them, or when `--quit` leaves an allow-listed app running |
| `finish <meeting> [--intent <id>] [--mode automatic\|three-pass] [--review <file>] [--json]` | Finish from local evidence and return a recoverable receipt. See [Finishing a meeting](#finishing-a-meeting). REPL: `meetings.finish({ ref, intent, mode?, review? })` |
| `polish build <file.polished.ts> [--check] [--dry-run] [--force] [--json]` | The polished meeting file: writes `<name>.polished.md` from the authored `export default defineMeetingsPolished({ … })` in the `.ts` and the live records of its parts (each part's corrected transcript with suggestions applied, speaker and term diffs with confidence and evidence, lines per person by band, open questions as `Q<n>`). `[[<token>:MM:SS]]` in authored text plays that part's record. Its fixed phrases come from `languages.<code>.render.polished` of the meeting's language (the file's `language`, default `global.language`); the file's own `phrases` win. The markdown is stamped: a build refuses to overwrite a hand edit (`--force` overwrites), `--check` reports clean, stale, hand-edited or missing and exits 1 unless clean. Never writes the `.ts` or a record. A file outside this repository imports `@genesiscz/utils/meetings/polished` after `tools link install`. REPL: `meetings.polish.build(file, force?)`, `meetings.polish.check(file)` |
| `polish init --from <draft.json\|polished.md> [--out <file.ts>] [--record <id...>] [--all-links] [--json]` | Writes a NEW `.polished.ts`, once. From a draft polished JSON every draft field becomes a config field or is kept under `extras` and reported. From a polished markdown that has no `.ts` (written by hand), the front matter and the authored sections (intro, glossary, references, summary, any other `##` section) become config fields, its play links `[[<token>:MM:SS]]` tokens, and each section the build writes from the records (participants, transcript, diffs, unresolved, open questions) keeps the markdown's text in `overrides.sections` (`null` for one it does not have), so the first build writes the same body; delete an override to let the records write that section. `--record` names the parts when the front matter (`meeting_records`, `meeting_record`, `record`) and the play links name none. A play link of an older meeting id or another time form (`6:07`) stays as written, so the first build changes no link; `--all-links` makes it a token too when its meeting resolves to a part's record at its label's second, and the first build then rewrites it to the record id. The first build of an unstamped markdown needs `--force`; it drops the front matter keys the config took over (`adopted.frontmatterKeys`, such as `meeting_record`) and writes its own (`meeting_records`). Refuses an existing file. REPL: `meetings.polish.init(from, out?, records?, allLinks?)` |
| `export <meeting> [--to <folder>] [--dry-run] [--if-edited beside\|refuse\|replace] [--json]` | The polished transcript (md, play links, dictionary, confirmed items) as `<folder>/<meeting id>.md`; the folder is `projects.<p>.export.folder` unless `--to` names one; the same meeting again replaces its file. When the note holds edits that the last export did not write, `--if-edited` decides (default `global.export.ifEdited`, `beside`): `beside` writes the new note as `<meeting id>.export-<local time>.md` next to it, `refuse` writes nothing and exits 1 with `[export-edited]`, `replace` overwrites the edits |
| `models show [meeting] [--project <name>] [--json]` | Which witness reads the words, and how meetings may ask a language model, each value with the level it came from. See [Asking a language model](#asking-a-language-model) |
| `models set <key> [value] [--project <name>] [--clear] [--json]` | Save one of those settings for every project, or for one; `--clear` removes it |
| `models calls <meeting> [--json]`, `models call <meeting> <id> [--json]` | The model calls of a meeting, newest first; one call with its whole question and answer |
| `window [meeting] [--place needs\|all\|<project>] [--tab transcript\|screen\|items\|speakers\|context] [--no-focus] [--no-build]` | Open the Meetings window of GenesisTools.app (the `meetings` app part); Settings → Meetings holds its pages. When the installed app lacks the Meetings part, the command builds it first; `--no-build` fails instead and says how to build it |
| `config show [path] [--json]` (alias `config get`), `config set <path> <json>`, `config unset <path>`, `config edit '[{"path": …, "value": …, "expect": …}, {"path": …, "unset": true}]'` | Read and write one setting; the path is dotted (`global.capture.activeFps`) or a JSON array of keys (`["projects","a.b","labels"]`); a write that would make the config invalid writes nothing. A path that names no setting (`global.capture.activFps`) is refused by `show` and `set` with the closest setting; `unset` still removes such a key. `config edit` makes several changes in one write: all of them, or none when one is refused |

## Finishing a meeting

Run `finish` with a stored meeting ID. It makes an intent ID, prints it and returns it in the receipt. Give it back with `--intent` to repeat the exact command if the reply is lost. The service method `meeting.finish` and the REPL method `meetings.finish` share the same operation and receipt.

```bash
tools meetings finish "$meeting" --json
tools meetings finish "$meeting" --intent "$intent" --json  # the same attempt again
```

Read `status` in the receipt. `complete` gives the local document path, digest and version. `partial` lists unavailable evidence, unresolved work or publication errors in `reasons`. `committed` says whether the meeting changes were saved. `conflict` means the request no longer matches an existing intent, its source, or the document. Resolve the cause before starting a new intent. If an earlier result was edited by hand, retrying that intent preserves the edited file. On cancellation or a lost transport reply, retry with the same intent and inputs to discover what was saved.

For three-pass review, use `--mode three-pass`. When `status` is `review`, use the neutral timed targets in `packet` to collect independent observations. Save only `packetId`, `sourceRevision`, and `observations` to the review JSON. Each observation names a `targetId` and an `answer` such as `{ "kind": "unclear" }`. Submit the file with a new intent because it adds input to the operation. A stale packet must be requested again.

```bash
tools meetings finish "$meeting" --mode three-pass --json
tools meetings finish "$meeting" --mode three-pass --review review.json --json
```

The two modes share the same speaker and term proposals. A three-pass response is independent
evidence. It does not enroll a voice or silently confirm a proposed owner. Both modes use local
extracts. A missing owner can leave an action unassigned. A screen spelling is a lead until a
person confirms the exact occurrence. Ordinary `suggest` and manual polishing remain available.

### After a recording

When a recording ends, the engine makes guesses by itself: `suggest` with the rules speakers, evidence and terms, in the
saved mode, else `automatic`. It adds suggested items and applies none. The job waits while any recording runs, while the
Mac is on battery, and until the transcript is there. A recording that starts during a run stops the run, and the job
starts again after it. `tools meetings jobs` lists the jobs, `jobs follow <job>` prints one live.

The engine hears the voices of a recording of up to eight hours. Of a longer one it hears the first eight, and the job
says from which time on the names come without the sound. When the service dies during a run, the job starts again by
itself, once.

`show`, `items`, `rows`, `transcript`, `summary`, `speakers stats`, `export`, `overview` and `polish build` print one line on
stderr while a job of the meeting waits or runs, and put `job` into their `--json` (a list keeps its shape, and the job
goes to stderr as JSON). `suggest`, `finish`, `voices apply` and `items by-channel` write the same items, so they refuse
with `job-running` while it runs. `--wait` on any of them waits for the job first, up to an hour.

### After your answers

An answer names the lines that its clip played, and an answer about a whole voice also gives the voice's other lines the
name as a guess. The voice library learns less than that: the sound of the clip alone. The whole voice helps guesses when
`meetings.voices.wholeVoices` is on, when several meetings have the voice, or when the meeting has no project.

A minute after your last statement about who speaks (an answer, an assignment, a split, a confirm or a rejection of a
speaker, or the Undo of one), the engine guesses the other lines again by itself. The end of a
`listen` round, the last open question, and the close of the last Meetings window start it at once. It is one run for a
round. A new answer during the run stops it, and it starts again when the answers stop. A word, a skip and a decision of
an agent start nothing.

The run costs nothing: it compares the voices that an earlier run heard, and asks no model. When the voices of the
recording are not saved yet, the job says so and changes nothing; `tools meetings jobs start <meeting>` hears them once.
While a round or a Meetings window is open, the open questions keep their text and stay open. Turn it off with
`tools meetings jobs set engine.afterAnswers off` (`--project <name>` for one project). It waits for power like the run
after a recording. The design is ADR 0119.

### When a voice changes, in other meetings

An answer also teaches the voice library, and a correction (`voices move`, `voices reject`, their Undo) takes a sample
away. Ten minutes after the last answer or correction in any meeting, the engine looks at the other meetings. It
compares the saved voices of each one with the samples of before and of now, and runs only where a voice would get
another name, or would change between a plain name and a percentage. A correction also deletes the guesses that name
the person, so a meeting that lost guesses always runs, unless an Undo gave them back. `jobs` says why: "The voice of
Alice got better in another meeting."

A meeting is left out when its voices are not saved (`jobs start <meeting>` hears them once), when a person decided every
line of it, when it is a copy of another recording, or when its own answers came last. A voice whose lines read the
right name already starts no run, and neither does one with fewer than three lines left to name. A meeting of a project
whose people have no seats is left out too, because the engine compares no saved voice there: `seats` says who sat where.

The run is the one after your answers: no model, no new listening, no change to a line that somebody confirmed. It goes
behind every other job. Turn it off with `tools meetings jobs set engine.otherMeetings off` (`--project <name>` for the
meetings of one project). The design is ADR 0123.

### Settings of these runs

Turn the run after a recording off with `tools meetings jobs set engine.afterRecording off` (`--project <name>` for one project), or let it run on
battery with `jobs set engine.onBattery run`. A meeting that no other app wrote down gets its words from your own recording; turn that off with
`jobs set ownWords off`. All of them are in Settings → Meetings → Engine, under "What runs by itself". `jobs settings` shows every value and where it comes from. The jobs and their logs are in `meetings-cache/jobs/`. The design is ADR 0087.

### What the automatic speaker labels mean

Ordinary `suggest` keeps its existing behavior. The two finish modes analyze local recordings
when the audio, clock and models are available. They check the microphone and the call separately.
The receipt and the document count confirmed, automatic and unnamed lines. The last count includes
unnamed lines without a question. A complete document can still contain unnamed speakers.

A listening question can point to similar passages. A personal answer confirms only the excerpt
you hear. Related guesses are optional and disappear after Undo or when the supporting evidence
changes. A participant list, an automatic match and a caption cannot assign an action to someone.

On a shared microphone, `transcript --with-suggested` can show an optional
`[Name: 64 %]` when separate recurring voices tend to have different source labels.
The score is the fraction of the other similar passages with this label, multiplied
by 65 percent. It measures label consistency. It cannot tell you the probability
that the person spoke. The preview leaves the decision open and adds no questions.
A score alone cannot make this a speaker assignment or a voice sample.

### When screen capture pauses

`show --json` lists the screen pauses with their start, duration and reported source.
`overview` shows the latest gap. Older recordings can have an unknown cause.
These gaps concern the screen and do not establish that the call transcript stopped.
A pause also stops the sound of our own recording. The capture streams stay open while it lasts, so a resume does not
wait for a new stream: the screen runs at its idle rate, and no screenshot is taken. One reminder comes per pause:
from the watcher while the meeting it follows still runs, and from the recorder itself for a recording that you started.
Set `sources.<source>.autoRecord.pauseReminderSec` (`wisprflow` or `recorder`) to change the default 120 seconds,
or set it to zero to disable the reminder. A recording that you started uses the value of `recorder`. The source's
notification switch also applies.

### When a recording has no seats

After enough verified microphone speech, finish asks once who used the microphone.
A roster identifies the account that joined. It cannot say whether someone else
was in the room. Check the names with `tools meetings seats "$meeting"`. If the
same people used the microphone throughout, record just those names and run
finish with a new intent.

```bash
tools meetings seats "$meeting" --room-only "Rae Finch" "Alex Reed"
tools meetings finish "$meeting" --json
```

Use one name for a sole occupant. For a changing room use timed seats instead.
This answer accepts no inferred remote seats. It cannot overwrite existing
seats, confirm a speaker or teach a voice. Undo the seat decision from the
journal and re-run finish to reconsider pending proposals. Previous documents
stay as published.

An old record with a missing recorder can recover a seat suggestion when its saved source
participant and recorder fields agree. Review the preview before applying it. A roster entry
alone does not establish a remote seat. `seats --apply` exits with status 1 when it has no
usable seat to write. Its JSON explains the refusal in `refused`. An existing seat map remains
untouched unless explicitly replaced.

When `voices preview` cannot produce lines because a prerequisite is missing, it exits with
status 1. Its JSON includes `lines: []`, `refused.reason` and `refused.hints`. A successful
preview retains its usual shape. Use one name without commas for each new voice owner.

### After a voice correction

Use `tools meetings voices corrections "$meeting" --json` to compare tentative voice suggestions
with their recorded support. Older items without that evidence are reported as unavailable. A change
to a compatible rival can make a suggestion stale even when the displayed person has not changed.
Use the returned comparison key and item ID to withdraw one stale suggestion through the decision journal.

```bash
tools meetings voices corrections "$meeting" --item "$item" --apply "$key" --json
```

By default comparisons run on request. The optional
`global.speakerLabels.voice.prepareCorrectionDrafts` setting prepares private local proposals during
job discovery and when learning, withdrawal or a voice edit affects an earlier suggestion.
The running service refreshes drafts without changing a published document. Without the service,
an explicit comparison still works locally. Reading ignores an outdated draft.

In the REPL, compare with `await meetings.voices.corrections({ meeting })`. A person can choose a
specific stale suggestion with `const { entry } = await meetings.voices.withdraw({ meeting, item, key })`.
Keep the returned token to undo that withdrawal with
`await (await meetings.open(meeting)).items.reopen({ token: entry.token })` or
`tools meetings reopen "$meeting" --token "$token" --json`.

### Why a voice has its name

In the mode `automatic`, each anonymous voice of the recording gets one guess for all its lines from two witnesses:

- **The sound**: the voice's prints against confirmed samples, joined with [the facts of the meeting](#names-from-the-facts-of-a-meeting).
- **The words**: who is called by name and answers, the verbs people use about themselves (Czech and Slovak), and how
  a person talks in at least 40 confirmed lines of other meetings.

`agreed` (both say the same person) shows the name with its percentage and asks nothing. `voice-only`, `words-only`,
`conflict` and `neither` ask one question for the whole voice. A voice that only the source
names takes that name as a guess, when the source writes it on this one voice and on hardly any other. A voice nobody can
name shows as `[Person 1]`. Every name
here is a guess: nothing applies it or learns from it until you answer. The possible people are the meeting's seats,
else who attended, else the people of its project, else its calendar entry, else the people whose voice was recognised.

#### A line that does not sound like its voice

A transcript line lasts until the next line starts, and the pause between them can be long. The engine listens to the
part with words only, and so does the clip of a question. It also hears each line of 1.5 seconds or more once by itself,
and compares it with the voice that the line was put into:

- The line is clearly nearer to another voice of the meeting: it shows the name of that voice.
- The line sounds like one person of the voice library, and not like its voice: it shows that person with 85 %.
- The line sounds like neither: it keeps the name with 60 % at most. A name that you give such a line stays on that line,
  and does not name the whole voice.

A voice that holds two people is taken apart before any of this. Its turns must fall into two groups that sound like two
people. The seats still set how many voices there can be.

When a voice at your microphone is a little too far from your samples, its lines show your name with 50 %, and one
question asks whether it is you.

The results are kept in the meeting's folder (`evidence/line-voices.json` and `evidence/sorted-voices.json`). They hold
no name, and the next run hears again what is missing. The decisions are in
`docs/adr/0129-meetings-a-line-is-judged-by-its-own-sound.md` and
`docs/adr/0130-meetings-a-voice-of-two-people-is-taken-apart.md`.

#### Names from the facts of a meeting

A meeting often knows who speaks before anybody knows the voice. The engine asks these facts about each voice:

It names the voice, and asks nothing about the name:

- The call marks one person, and nearly nobody else, while the voice of the call speaks.

It is a guess, and a question asks about it:

- The call mostly marks one person while the voice speaks.
- One voice lasts at your microphone, and the seats have one person there.
- Two people are in the call, and one voice lasts on each side: the voice of the call is the other person.
- Several voices last at your microphone, and the source writes your name on one of them.
- The source writes one person's name on this voice and on nearly no other.

The lines keep their number (`[Person 1]`), and only the question proposes the person:

- Every other voice of the call has a name, and one person has no voice.

It takes a guess away:

- The person was muted, or was not in the call, while the voice spoke.

Two facts that agree name the voice together. Two that disagree name nobody, and the question shows both people. A name
that you gave, and a sure match with a saved voice, always win. When nobody has a saved sample of the person yet, the
engine asks once, with the name and the reason: "This is the only voice at your microphone for 12 minutes. Is it you?"
Your answer saves the first sample.

`meetings show` lists these voices with their facts, and the detail of each line says the fact too.

`meetings.voices.witnesses` decides what the facts may do, for every meeting:

- `teach` (the default): they name voices, and such a voice of 30 seconds or more also helps to guess in later meetings.
  It is never saved as a sample, it never supports a name that is applied, and your answer replaces it.
- `name`: they name voices of their own meeting only.
- `off`: they name nobody. The name that the call or the transcript shows on a voice stays a guess, as before.

```sh
tools meetings jobs set witnesses name
```

The measured share of right names for each fact is in `docs/adr/0125-meetings-witnesses-name-and-teach.md`.

#### One question for a voice of several meetings

The engine compares the voices that nobody knows for sure over all meetings. When one of them speaks in several, one
meeting asks: "This voice speaks in 5 meetings, 42 minutes in all. Who is it?" The other meetings keep `Person 1`, or their
guess, and `meetings show` says where the question is open. They ask nothing.

- Your answer names the voice in its own meeting. The engine then compares the voice in the other meetings again and
  shows the name there as a guess with a percentage. When it finds somebody else there, or nobody, that meeting asks.
- When you skip the question, or say that it is somebody else, the next meeting asks.
- Undo takes the answer back in all of them.

```sh
tools meetings voices unknown
tools meetings voices unknown --meeting harbor-sync --json
tools meetings voices apart 3f9c21ab04de
tools meetings voices apart 3f9c21ab04de 77b0e1c2d3f4 --undo
tools meetings jobs set unknown each
```

`voices unknown` lists each unknown person with the meetings, the minutes, a place to listen to and the voice ids. When
two voices are not the same person, `voices apart` says so. Without other ids it means all voices that this one is joined
with. Each of them then asks for itself, and that is kept. `each` turns this off: every meeting asks. REPL:
`meetings.voices.unknown({ meeting })`, `meetings.voices.apart({ voice, from, undo })`. The measured numbers are in
`docs/adr/0128-meetings-one-question-for-a-voice-of-several-meetings.md`.

**The percentage belongs to the line, not only to the voice.** It starts from what the voice's name is worth and gets
lower for each other voice in the line and for a short sound. A voice named at 97 % that speaks alone for four seconds
shows 97 %. Alone for half a second it shows 52 %. With a fifth of the line spoken by somebody else it shows 70 % after
three seconds.

**A name that the recorder or the meeting app wrote is one witness, not a fact**, because it writes the owner's name on
every line that it takes for the microphone. After the engine has read the voices, such a name is plain when the voice of
the line agrees, or when one person sits at that microphone and nothing speaks against it. When the voice is somebody
else's, the line shows that person as a guess. When several people use the microphone and the voice of the line is short,
mixed or unknown, the name itself shows as a guess (50 % without any known voice). A name that you gave or confirmed
always stays plain, and a meeting that the engine has not read keeps the names of its source. The numbers of both rules
are in [ADR 0121](../../docs/adr/0121-meetings-a-percentage-counts-the-line.md).

A meeting without a project, or without a list of its people, compares each voice with every saved voice. Such a name
needs 65 % and 30 seconds of speech; under that the voice keeps its number. When the call showed its people but the
meeting has no project, only those people compete. The engine job's notes say which of the two ran. These names are
guesses too, and no sample is added ([ADR 0096](../../docs/adr/0096-meetings-recording-without-a-project.md)).

One old answer can name many lines at once, and some of them can hold another voice. When the voice of such lines has
another name, one question asks about all of them together ("You gave 12 lines to Alice, and the voice in them is Bob's.
Who speaks there?"). The name must come from evidence that the answer did not make: a line you named by ear, the samples of
other meetings with the call and the words, or most of your other answers about the same voice. Another person takes
exactly these lines, the first person keeps them, and so does a skip. The question comes once for each pair of people in
a meeting, and Undo restores the lines and their voice samples. It takes one person, never "none of these" or a split.
The conditions and the counts are in [ADR 0098](../../docs/adr/0098-meetings-contradicted-answers-ask-once.md).

`evidence <meeting> --raw` prints the voices with their state, both witnesses, the rules and the quoted lines (`voices`).
`transcript --format json` carries each line's `voiceGroup`. REPL: `await meetings.open(id).lines({ withSuggested: true })`
returns the same `voices`. Turn the words off with `tools meetings models set witness off`. The numbers are in
[ADR 0088](../../docs/adr/0088-meetings-words-witness-and-agreement.md).

### Asking a language model

The meetings engine can ask a language model who each voice is, from the words alone, and it can ask for a
[summary](#a-summary-of-a-meeting). Every such call goes through one
door with the settings below. Each key can be saved for every project and again on one project, which wins.

| Key | Values | Default |
| --- | --- | --- |
| `words.witness` | `off`, `rules` (local rules, nothing leaves this Mac), `model` | `rules` |
| `words.cutLines` | `on`, `off` (one name for a line that the room and the call share) | `on` in the automatic mode, else `off` |
| `models.access` | `off`, `subscriptions` (only flat-plan accounts), `all` (also an API account you name) | `subscriptions` |
| `models.account` | `auto`, or the name of an account | `auto` |
| `models.name` | a model id | the account's default model |
| `models.runs` | `here`, `server` (no server can be connected yet, so a call is refused) | `here` |
| `models.log` | `full`, `off` (only the facts, not the texts) | `full` |

```sh
tools meetings models show --project work
tools meetings models set access off --project work
tools meetings models set cutLines off --project work
tools meetings models calls last
tools meetings models call last last
```

`words.cutLines` decides what happens to a line in which a person in the room and a person on the call both speak. The
recorder writes each channel down by itself, so its own segments give the word where the line changes hands. When the
sound shows the same change, the line is shown as two guesses, each with its own percentage. Reject the cut to take it
back: the next `suggest` gives the line one name and does not cut it again. The design is in
[ADR 0093](../../docs/adr/0093-meetings-recorder-words-choose-a-channel-and-cut-a-line.md).

With `subscriptions`, an API key is never used, also when every subscription is at its limit: the call is then refused
with the reason. With `all`, an API account is used only when `models.account` names it, and each call can cost money.

Each call is one file in the meeting's `model-calls/` folder, which only you can read. It is written before the text is
sent, and also for a call that is refused, fails or is cancelled. It is deleted with the meeting. The files hold no
credential. The design is in [the decision](../../docs/adr/0099-meetings-model-door.md).

### A summary of a meeting

`tools meetings summary <meeting>` shows the saved summary and asks no model. `--make` asks one, through the door above:
it first shows how many lines go to which account and model, the most tokens and the highest list price, and then asks for
a yes. Without a terminal it sends nothing unless you add `--yes`. A new summary replaces the old one. When the model gives
no answer, the old one stays.

- Each point shows its lines with time, speaker and words. A point that cites no line, or a line that does not exist, is
  left out and counted.
- `[Name]` is a guess. A guessed speaker goes to the model without the guessed name, and the owner of an ask is also a
  guess when no cited line shows the name.
- When the transcript changed after the summary was made, it says "Made from an older version of the transcript." A new
  title changes nothing.

`tools meetings jobs set engine.afterFinish summary` (`--project <name>` for one project) makes a summary by itself after
`finish` in automatic mode, and only when the saved one is not current. It is off by default. The file is `summary.json` in
the meeting's folder.

In the Meetings window the button **Summary** in the meeting's header opens it beside the transcript or the rows. Each
point has a line with the times it rests on: a click opens the cited lines, a click on a time plays it, and a click on
the text goes to that line of the transcript. **Make a summary…** shows what is sent, the account, the model and the
highest price, and sends it only after **Send**. The copy button puts the summary on the clipboard as Markdown. The design is in [ADR 0112](../../docs/adr/0112-meetings-summary-cites-its-lines.md).

### Comparing local implementations

On macOS, `bun scripts/benchmarks/meetings/regression.ts whole --case "$copy" --out "$receipt"`
runs four separate local processes with networking disabled. Use a private, unreviewed copy.
The [input schema](../../scripts/benchmarks/meetings/whole-meeting.ts) fixes the file list and SHA-256
of every file. The directory needs a version 1 manifest with role `unreviewed-copy`, a `files` map,
the unedited record and three source copies, the original recording copied as `recording.ogg`,
the frame and OCR indexes, and the original energy and echo caches. Each worker writes to its own
temporary store. No name, transcript, file path or enrollment leaves the worker in the report.
A different speaker or a report of several voices reopens the disputed line. The receipt and
document give the time. The listener can correct the name or split the voices. An independent
observation supplies neither a confirmation nor a training example. An uncertain reply leaves
the original question pending.

A three-pass review packet is pending work. An unchanged provider label is not a verified name.

A version 2 blind replay can omit both energy and echo files. This also removes the stored
channel assignment from the replay input. Automatic and three-pass measure verified stereo
audio in temporary storage. A failed calibration stays unavailable. The same measurement runs
for an explicit `evidence --voice-features` request. Ordinary reads only consult saved measurements.
The comparison measures queue size and coverage. Verifying accuracy requires separate listening.

Add `--audit "$private_rows"` to save a private scoring key with source ordinals, timing, speaker
bands and roster positions. Keep that key away from the listener. Missing line ends use the same
next-line playback bounds as the transcript reader. After listening, run the scorer from the repository root:

```sh
bun scripts/benchmarks/meetings/regression.ts adjudicate \
    --audit "$private_rows" \
    --answers "$listened" \
    --out "$receipt"
```

The [scorer](../../scripts/benchmarks/meetings/whole-score.ts)
requires the same case digest and exact intervals. An integer answer is a zero-based roster position.
Other answers are `other`, `multiple`, `unclear` and `wrong-clip`. An unanswered interval remains unscored.
No answer enters a meeting record or a voice library.

From the repository root, run `bun scripts/benchmarks/meetings/regression.ts self-test` on macOS.
The harness runs independent private processes, checks known corruptions and never selects a default.
Run `bun scripts/benchmarks/meetings/regression.ts probe --out "$new_report"` for a controlled
overlap. The generated signal checks which samples a selector keeps. It cannot establish how well
a recognizer identifies a person. A missing reference backend is reported as unavailable.

The private probe runs four sampling controls and every [diarizer](lib/engine/diarization/registry.ts) a
mode can bind, except `captured`. Each uses the installed segmentation and CAM++ files and needs the local
ONNX Runtime binding already present in the shared package store. A missing binding is reported as
unavailable. No model is downloaded. Compare `detectionChecks` for repeated outputs in reverse order.
A repeated failure is unavailable. The synthetic timing mask alone is unsuitable for ranking voices.
The probe also checks that the delegated compute route gives the same turns as the native sherpa
grouping it runs. No mode binds that grouping.

The benchmark-only diarizers `sherpa`, `sherpa-wespeaker`, `constrained`, `frame-aware` and `windowed`
were removed after the global grouping beat them on the same tests. The `recording` diarizer and its
one-pass linker were removed when `automatic` moved to `global`
([the decision](../../docs/adr/0074-meetings-global-grouping.md)).

The [global diarizer](lib/engine/diarization/GlobalVoices.ts) (`global`) cuts the recording into 10 s
segmentation windows and groups every local voice of the recording at once. Each window names its voices anew.
A spectral rule on the CAM++ vectors finds the number of voices, and a second pass places short
speech and keeps two voices of one window apart. The people seated at a channel plus one cap the
number of voices and never force it. A channel with no burst long enough for a vector is one voice.
The `automatic` and `three-pass` modes bind it. Measure it with
`bun scripts/benchmarks/meetings/diar/run.ts diarize --diarizer global` and `score`, and the names a whole
finish gives with `bun scripts/benchmarks/meetings/diar/finish.ts`.

Use [comparePlacements](../../scripts/benchmarks/meetings/turn-reference.ts) to check stability
under both changes. Supply the same clock, the common byte-identical physical span and the same
nonoverlapping target intervals. Compare which pairs belong together within each run. Keep lost
coverage and changed speech intervals visible alongside the pair count.

For a real local comparison, pass one verified channel at a time to
[probeTurnBackends](../../scripts/benchmarks/meetings/turn-reference.ts). Give only the scorer the
independently reviewed intervals. Compute same-person splits, different-person joins and unresolved
pairs inside each request. Preserve a separate mixed-voice control. Exporting a roster, switching a
default or adding a Python fallback is outside this comparison.

To inspect a selected backend and sampler together, supply a verified `pcm`, local `models` and a
sampling input with independent masks on that same physical clock. The detector replaces the old
turns. Omit any previous `targetGroup`. This example uses only private engine APIs. The `global` backend reads
the turns from `pcm` with the two local ONNX files of `models` (`segmentation` and `embedding`), so `lines` stays
empty. The `captured` backend reads no sound: it replays the anonymous turns that you pass in `lines`, and it fails
without them.

```ts
const detector = substitute(modes.automatic, { operation: "diarize", adapter: "global" });
const engine = new MeetingEngine(substitute(detector, { operation: "sample", adapter: "exclusive-turn" }));
const route = await engine.detectRoute({ request: { pcm, models, timeoutMs: 45000, lines: [] } });
const selection = engine.sampler.select(route.bind(input));
```

A sampling preview supplies `resources.turns.request` and `resources.sampling`. Its `onWindows` callback
can inspect the anonymous evidence. Only a separate, calibrated `resources.turns.project` can offer
a mapping to the evidence rule. See [the decision](../../docs/adr/0068-meetings-anonymous-turns.md).

### Comparing local and delegated computation

The private `placement` benchmark runs the same invented fixture in the process and across a
local pipe. It opens no listener. It accepts no meeting ID, recording, account or model URL.
Use a fresh private home inside a temporary directory. Both the manifest and the receipt are local.
It needs macOS: the pipe host runs in the macOS sandbox, and the benchmark refuses other platforms.

```sh
run_dir=$(mktemp -d)
mkdir "$run_dir/fixture"
for first in local pipe; do
    printf '{"fixture":"placement-v1","first":"%s"}\n' "$first" > "$run_dir/$first.json"
    TMPDIR="$run_dir/" HOME="$run_dir/fixture" GENESIS_TOOLS_HOME="$run_dir/fixture" \
        bun --no-env-file scripts/benchmarks/meetings/regression.ts placement \
        --manifest "$run_dir/$first.json" --out "$run_dir/$first-result.json"
done
```

Compare the semantic hashes and the rollback result before interpreting timings. The byte counts
cover serialized request and reply payloads. Parent CPU and process peak memory are separate from
the worker's cumulative CPU and peak memory. A partial document must remain partial. The ranking
fixture can select supplied excerpts only and cannot invent an action owner or change a citation.
The normal finish path continues to run locally. See [the decision](../../docs/adr/0069-meetings-inference-recovery.md).

A display change can pass a prior verified analysis and a subrange to the private preview.
The subrange must match the original samples, recording, piece, track, channel, presentation and clock.

### Changing one engine implementation locally

The [mode recipes](lib/engine/modes/index.ts) are immutable selections. The [parts table](lib/engine/modes/parts.ts)
owns their legal implementations. Keep experimental choices private. A missing model, physical route, verified
cut or frozen knowledge view is unavailable. The [engine](lib/engine/MeetingEngine.ts) checks for those inputs.

For a new sampler, extend [VoiceSampler](lib/engine/sampling/VoiceSampler.ts) in a PascalCase file beside
[CleanInteriorSampler](lib/engine/sampling/CleanInteriorSampler.ts). Implement the cut over already verified
intervals, give the class a unique ID and add its constructor to the [sampling registry](lib/engine/sampling/registry.ts).
The identifier union follows the registry. The base class checks bounds, computes exclusions and accounts for
eligibility. Preserve the independent overlap and model checks.

```ts
const recipe = defineMeetingsMode({ extends: modes.automatic, parts: { sample: "clean-interior" } });
const engine = new MeetingEngine(recipe);
const selection = engine.sampler.select(input);
const result = await previewComparison({ store, record, rules: ["speakers"], recipe, resources: { sampling } });
```

Here `sampling` supplies the verified audio, clock and encoder. It has no selector. Compare the same input
under the whole-line control, inspect the encoder's bytes and check the resulting speaker proposal.
See [the integration test](lib/seat-voice.test.ts) and [the composition decision](../../docs/adr/0063-meetings-composition.md).
A proposal preview never publishes a document. The finish operation additionally reads the selected context,
prepares authorized terms and builds the document. Ordinary recording behavior remains unchanged.

## Permanent source audio

`source-audio/` inside each meeting record holds verified, content-addressed source media. The record stores its source ID, source meeting ID, SHA256, byte count, saved time and path under `audio.sources`. `show` prints the hash, `list` marks preserved audio, and the native list shows Audio preserved. These files are independent of screen recordings. Capture retention and automatic cleanup presets keep them. Explicit deletion of a meeting remains a separate user action.

`source-copy/` inside each meeting record holds the record's own copy of what its source answered: `meeting.json` (the transcript, the speakers and the participants), `evidence.json` (the mic and system segments) and `clock.json` (transcript second 0). `new` and `link` write it, and every later read refreshes it when the answer changed, so a record made before this copy existed gets all three parts the first time it is opened (that first read may still ask a remote source for the evidence and the clock). `transcript --probe-thresholds` reads the copy when the source cannot answer but never writes or refreshes it. Once a record has its copy of a part, a read of that part asks its source only for what is on this Mac (Wispr Flow's own data, an imported export), never a remote service such as the Wispr Flow MCP, so `show` or the window never asks for the vault key. `new`, `link` and a refresh still read the source in full; run `tools meetings link <meeting> wisprflow:<id>` to bring a change that exists only on the Wispr Flow server into the copy. When the source cannot answer (its app is gone, an imported export was removed, a remote service is down, or the running code cannot open it), `show`, `transcript` and the window read the copy instead. A source that answers no evidence after it answered some keeps the saved evidence. A joined record's `source-copy/` holds the joined meeting under `<first>+<second>` (see `join`), which no read refreshes; the join and its repair also keep each recording's own answer as that recording's copy in `source-copy/recordings/<id>/`, so a read of one of its recordings (a polished file's part) reads that recording's own source with its own copy behind it, and writes no copy.

A meeting someone else recorded (a Wispr Flow export imported with `tools wisprflow meetings import`) keeps `recordedBy` in its record: its `self` participant is the person at that microphone, so channel attribution still works, and `show` and the window name that person "(recorded the call)" instead of "(you)".

`sources.wisprflow.preserveAudio` defaults to `true`, with a toggle in Meetings settings under Recording → Source audio. The login daemon starts the watcher, which checks local files every 15 seconds even when screen capture autostart is off. It skips the current live upload and retries delayed publications. A completed local file is normally archived on the next tick, within one minute when the watcher is running and a copy can finish in that time. If the app is stopped, disk writes fail or the provider has not published audio, the next successful look retries. Nothing downloads from a remote provider for discovery or backfill.

Historical backfill is explicit. Save and inspect the read-only plan, then apply that exact file:

```bash
./tools meetings audio plan > /absolute/private/audio-plan.json
./tools meetings audio apply /absolute/private/audio-plan.json
```

The plan reconciles every local provider file, the legacy `meetings-audio-archive/` files and owned media. It reports missing, conflicting, live and unmatched sources, including orphan files whose metadata disappeared. Apply revalidates file hashes, sizes, availability, live state, store root and record links. It creates records only for sources with local metadata, never changes originals, and supports retry after partial progress. Files whose provider and legacy digests disagree are left for investigation. Once provider files are gone, the owned copy still serves playback, listen clips and evidence audio. Audio reads do not archive or mutate records.

The shared service exposes `sourceAudio.plan` and `sourceAudio.apply({ plan })`. The REPL exposes `meetings.audio.plan()` and `meetings.audio.apply(plan)` through the same implementation. Apply is an explicit write operation. Plan performs local reads only.

### Our own tracks after the source stopped and went on

The Meetings recorder keeps the microphone and the call beside the source's sound, and each recording measures how far
its tracks are from the transcript. When a source ends a meeting and goes on with it later, its transcript closes the
hole and our tracks do not. The clock then has a correction for each side of the hole, and our sound from the hole has
no place on the transcript: playback, clips and voice samples take the source's own sound there. A recording measured
before 2026-12-22 has one correction only, and the call track of some has none, so it lies up to 2 seconds beside the
transcript. This finds and repairs both:

```bash
./tools meetings audio clock <meeting>          # compare one recording; every recording without a meeting
./tools meetings audio clock <meeting> --apply  # save the clocks that change, after a backup of the old ones
```

A recording whose tracks stay within 0.1 seconds keeps the clock it has. The measured clock is in
`evidence/sound-clock.json`. It is made once, when the voices of a meeting are first compared, and again only by this
command; no read of a meeting measures it. A voice sample that was cut before the tracks moved still plays the sound that
it was cut from. Pictures, call readings, stays and captions follow a hole through the same file. The REPL has `meetings.audio.clock({ meeting, apply })`. Why and how:
[ADR 0120](../../docs/adr/0120-meetings-the-clock-of-our-tracks-has-steps.md).

### Lines that the source wrote too early

A source can lose a piece of one side in its sound file, for example when somebody dictates with the same app during a
call. It then writes the final lines of that side with the time of the short file, minutes before they were said. Its
live lines keep the right time, so the engine moves the final lines back, together with every item on them and the sound
of that side. A finish does that before it names lines. This does only the move:

```bash
./tools meetings audio lines <meeting>          # what would move; every meeting without one
./tools meetings audio lines <meeting> --apply  # move it, after a backup of the meeting's folder
```

`meetings sources <meeting>` says how many lines stood too early and where a side has no sound. The REPL has
`meetings.audio.lines({ meeting, apply })`. Why and how:
[ADR 0133](../../docs/adr/0133-meetings-a-source-that-lost-sound-wrote-its-lines-too-early.md).

## The meeting record

One folder per meeting, `~/.genesis-tools/meetings/<YYYY-MM-DD_HH-MM>-<title>/meeting.json`. A meeting is named by its
id, a unique prefix of it, `last`, or a source reference such as `wisprflow:1a2b3c4d`. Every change adds one line to
the record's `history`, and a change that would make the record invalid writes nothing.

A refusal a client may act on leads its `✗` line on stderr with a code in brackets, and exits 1. A state of the
meeting: `[no-transcript-source]`, the meeting has no linked source with a transcript or audio (`transcript`,
`speakers stats`, `suggest`, `evidence`, `export`, `play`); the Meetings window shows its empty state on it. A conflict:
`[config-stale]`, `[export-edited]`, `[export-unsafe-path]`, `[item-changed]`, `[dictionary-exists]`, `[source-linked]`. The code is for
programs; the sentence after it is for people.

Every command that creates or changes a meeting resolves its project in this order: `--project` (a new name joins
the known projects), the meeting's own, one matching project (`projects.<name>.match`), a choice in a terminal, and
without a terminal no project. `show` then says how to set it.

A meeting has one project and any `labels`, so meetings group finer without sub-projects.

### Ask each time

A meeting that ended with no project gets one question in the decision inbox (the widget inbox, the dev-dashboard
`/qa` page and a notification), once. It is asked when the meeting ends, whatever started its recording: the recorder
process asks after its stop, and `new --source` and `link` ask when the source gives the meeting its end. The watcher
asks on each look too (`assign sweep`), and its sweep is what reads the answers back, so it runs while autoRecord is
on and, with autoRecord off, while a question or a folder step waits (an end that posts a question starts it). Only
meetings that ended after the first sweep (or the first ask) are asked, within `global.assign.lookbackHours` (48). An
end that cannot be asked about (the record does not show the end, or the post fails) is a warning in the day log that
names the meeting. The question ranks the known projects, each with
its reasons, best first (`assign proposals` shows the same):

| Reason | Points |
|---|---|
| The source folder the meeting is in is paired with the project (`sources.wisprflow.match.<p>.folders`) | 100 |
| An overlapping calendar entry is in one of the project's calendars (`match.calendar.calendars`) | 60 |
| The title has one of the project's words (`match.title.words`) | 40 |
| People paired with the project are on an overlapping entry, in the transcript, or among the recognised voices | 15 each, 60 at most |
| Other people who were in the project's earlier meetings more often than in any other project's | 10 each, 30 at most |
| Words of the project's own dictionary were said, and no other dictionary has them | 5 each, 30 at most |
| Title words the project's earlier meetings had | 8 each, 24 at most |

When the best project leads the next one by 20 points or more, the question says "This looks like <project>". That is a
guess: only an answer (or `assign apply`, `set --project`) sets a project. When the engine's own run then recognises
voices that point to another project than the open question names first, the question is asked again with the new
reasons and the old one is withdrawn, so one question stays open. A project that `assign` gives to a meeting the engine
already worked on runs the engine once more, under `engine.afterRecording`, because the project's dictionary and samples
now count.

It also lists the calendar entries that overlap the meeting (Apple Calendar, which holds the synced Outlook and Teams
accounts, merged with Wispr Flow's own calendar, which has the attendees' emails), the labels, and the Wispr folder
step. A calendar that cannot be read says so in the question; an unread calendar is never "no entries". The answer
applies everything at once: the project (a new name joins the known projects), the labels, the picked entry (its
attendees are paired with the project, `pairedBy: [{ kind: "calendar", entryId, ... }]`) and the folder pairing.
A wrong pick is undone with `projects unpair --entry <id>`: it removes only the pairings no other source holds.

The Wispr folder ladder: Wispr Flow cannot be changed from here (its MCP tools only read; its `wispr-flow://` scheme
only opens pages). A meeting in a folder no project has is offered to pair that folder. A meeting in no folder: the
question tells you to move it in Wispr Flow, and the next sweep that sees it in a folder asks to pair that folder.

## Recording

`record start` checks Screen Recording first, by the classic route: granted already, then the macOS prompt for the
identity that captures (GenesisTools.app when it is installed, else the terminal), then GenesisTools.app's own
permission window, and without the app it says what to install and grant. Without a terminal (`--yes`, the daemon) it
never prompts and only says what to run.

The recorder is a frame recorder from `src/utils/screen-recorder/` (`capture.backend`: `native`, GenesisTools'
own `ax-tool capture`, by default; or `peekaboo`). It records in pieces of `capture.pieceSec` (30 s by default, 5 to 180) with the capture policy every recorder follows (`capture.activeFps`,
`idleFps`, `threshold`, `resolutionCap`) plus the recorder's own block (`capture.recorders.native`: `quietMs`,
`heartbeatSec`, `maxMb`, unset keeps ax-tool's own; `capture.recorders.peekaboo` has no keys of its own), converts
each frame to JPEG under the meeting's `frames/` as `<HH-MM-SS-mmm>-d<displayId>.jpg`, and lists it in the frame
index `frames.jsonl` (`file`, `at`, `displayId`, `changePercent`, `reason`, `motionBoxes`). Each capture ends at its
duration plus 30 s; a hung one is stopped and counts as a failed capture.

OCR is a second phase in a process of its own, so a stuck OCR never holds or stops the capture. The recorder starts
`tools meetings ocr <meeting> --follow` at its start: one worker per meeting (`ocr.pid` in the meeting folder) reads
each indexed frame that has no `ocr.jsonl` row yet, in index order, with Vision in the OCR languages of the meeting
language (`languages.<global.language>.ocr`, `cs-CZ` and `en-US` for `cs`), appends its row (each names its
`displayId`), and ends once the recording stopped and every frame has a row. A restart goes on where `ocr.jsonl` ends.
A `--follow` worker and its OCR helper run at niceness 10, so the call goes first; a run by hand has normal priority.
A read that throws is tried again; after 3 failed reads in a row the worker starts a fresh OCR helper (a long-lived
one answered every read with `CRImageReaderError error 1` for an hour on 2026-11-11). When the fresh helper fails too,
the worker reads a different frame right after: when that one reads, the first frame is bad and gets a row with
`failed`, `attempts` and no text. When it fails as well, Vision is down on this Mac (on 2026-11-11 every read timed
out for hours while `ANECompilerService` ran at 96% CPU): the worker writes nothing, waits on the same frame (30 s,
1 min, 2 min, then every 5 min) and tries it again, and a `--follow` worker keeps waiting through the outage. One
notice per outage says "Text reading (OCR) fails on this Mac", and "Text reading works again" at its end, as
`capture.failureNotices` sets (`failing-and-recovered`, `failing` or `off`). After reads work again the worker gives
each failed row another round, at most 3 rounds per frame; `ocr --retry-failed` reads every failed row again. The watcher starts a
worker for a meeting of the last two days whose index lists frames without a row while no worker runs. A meeting
recorded before the index has only `ocr.jsonl`; every reader takes its rows as the frame list.

`capture.ocr` decides which kept frames OCR reads. `threshold` (0 to 1, default 0) is an OCR-only change threshold
beside `capture.threshold`: a kept frame that changed less keeps the previous frame's text for its display.
`skipTextless` (default off) reads the changed area at Vision's fast level first, and a frame whose changed area holds
no text, before or now, keeps the previous text too. A skipped frame's `ocr.jsonl` row carries the copied text and
`skipped` (`below-threshold` or `no-text`). `region` (`frame` by default, or `changed`) reads only the changed areas
of a frame (at most four, each grown to hold every line it touches) and keeps the previous frame's other lines; the
row's `blocks` stay in whole-frame coordinates and `regions` lists the areas read. It is off by default because a crop
costs about as much as a whole read (each Vision call costs about 110 ms of CPU or more) and reads more small text than
a whole read of a wide frame does, so the text would change (`docs/benchmarks-cpu.md`, 2026-11-05). The first frame of
each capture and each display switch is always read whole.

`capture.ocr.read` selects `frame` or `tiles` (default) for a full-frame read, including the first frame and display switches.
`frame` keeps the existing whole-image read with language correction. `tiles` reads the original image through Vision
regions, with language correction off: a grid whose tiles are at most `capture.ocr.tilePx` (default 960) frame pixels
on their longest side, top row first, so a 2880 px frame is read as 3×2. Each tile extends 3% of the image past its
inner edges. A line read twice, or a seam tile's cut piece of a line another tile read whole, is kept once (the whole
line); block bounds stay in full-image coordinates. On 12 kept frames of three displays (2026-11-09) the 3×2 grid read
86% of the words any grid read, against 80% for the two strips and 42% for one region, at about 400 ms CPU per frame
against 180 ms; a smaller `tilePx` reads smaller text and costs more CPU (720: 88%, 440 ms). No tile crop files are made. The existing vertical-crop fallback for images
larger than 6000 pixels remains unchanged. `region: changed` still controls changed-area crops independently; `read`
applies when a full-frame read is needed. The default and second-meeting measurements are recorded in
`docs/benchmarks-cpu.md`.

`capture.displays` picks what is recorded: `follow-focus` (default) records one display, the one with the focused
window, and moves to another display when the focus moves there (a recorder that cannot follow the focus records the
main display and says so); `all` records every connected display at once, one capture per display per piece; `main`;
or a screen index. One display costs one capture; `all` costs one for each display (`record cost` prints both). Each piece reads the display list again by id, so a display that is connected joins at
the next piece and one that is removed leaves without an error. When an asked index is not connected, the main
display stands in and the warning says since when.

Kept frames are JPEG while a meeting records. Every 10 minutes the watcher looks for meetings whose recorder stopped,
whose every kept frame has its OCR row and whose capture is `capture.frameCompression.afterMinutes` (60) old, and starts
one background pass (`frames compress --due --background`, on wall power only) that encodes their frames as WebP of at
most `capture.frameCompression.maxKb` (400 KB; a target: a frame that is larger even at the lowest quality is kept
as that larger WebP) with `cwebp` (`brew install webp`), starting at quality
`capture.frameCompression.quality` (80). A frame keeps its size in pixels, because the OCR boxes are counted in them;
only the quality drops. The pass writes each WebP whole beside its JPEG, then points the rows of `frames.jsonl`,
`ocr.jsonl` and `recording.json` at the WebPs, then removes the JPEGs, so a pass that dies is finished by the next
one. The files keep their times, so retention counts the same days. Identical frames of copied meetings share one WebP
(an APFS clone) when one pass takes them together. Measured 2026-12-16 on 397 frames of 33 meetings (every 60th frame; a JPEG is
627 KB on average): at 400 KB a WebP is 238 KB on average (38% of the JPEG), 94% of the frames stay at quality 80, and an
OCR read of the WebP gives 89% of the words that a read of the JPEG gives. At 200 KB it is 179 KB and 85%; with a top
quality of 95 at 400 KB it is 349 KB and 91%. A lossless copy is the ceiling, and it is not 100%: a lossless WebP (twice
the size of the JPEG) gives 94%, and a PNG that `sips` makes from the JPEG gives 93.5% (71 frames of 50 meetings). So
about 6 points are the reader's own answer to any other encoding of the same picture, and 4 to 5 points are the size
limit. The same JPEG read twice gives 100%. An earlier run at 200 KB on one meeting (2026-12-15, 763 frames, 2880 px wide):
520 MB became 145 MB and the read gave 84% of the words (78% for the dense frames, which went to quality 25 to 39); the
cwebp text preset and method 6 changed that by 1 point at most. That is why the pass waits for the OCR, and why
`ocr --retry-failed` after it reads a weaker picture. Turn it off with
`tools meetings config set global.capture.frameCompression.enabled false`.

Frames stay on this Mac and never go into an export. Once a day the watcher moves the pictures (`frames/`) of each
meeting whose newest capture file (a frame, the frame list or an OCR line) is older than `capture.retentionDays` (365;
a frame whose OCR is missing, failed or found no text keeps its picture for ever, because the picture is all there is
of it)
into the GenesisTools trash (restorable for an hour with `tools rm restore <batch>`). The screen text
(`ocr.jsonl`) and the frame list (`frames.jsonl`) stay, as the meeting record, its items and the recording block do. The
recorded sound (`audio/`, `audio.jsonl`) goes only when `capture.audioRetentionDays` is set, that many days after its
own newest file. The editor files made from the pictures (`recording.json`, `proxy.mp4`, `proxy.transcript.json`) go
with them; opening the editor rewrites those files, so it never postpones a meeting's retention. The setting is the
owner's permission, so the pass asks nothing. A path that a `tools rm` rule keeps for a reason (git tracks it, a
repository is inside) stays: the day log gets a warning, and
`retention-last.json` beside the meetings counts it as `left` and says when the pass last ran. It
never touches the meeting being recorded. When a source is linked, `record stop` stores its clock, so
`screen --at` takes transcript times. A frame is taken only when the screen changes, so `screen --at` shows, per
display, the frame still on that screen; a time outside the recorded spans says so and when the recording ran.

While it runs, the recorder is a live recording (`<genesis-tools root>/recordings/live/<id>.json`, kind `meeting`)
with a JSON-RPC socket beside it. The socket serves the recorder's `RecorderControl`
(`src/utils/screen-recorder/control.ts`), the one method set of every recorder kind: `status`, `pause`, `resume`,
`stop {wait}`, `displays.list|add|remove|switch|mode`, `jobs.list`, `audio.list|mute|setInput`,
`settings.get|set`, and `subscribe` (events `state`, `frame`, `displays`, `warning`,
`microphone`, `progress`, `ended`).
`RecorderClient` is the same interface over the socket, and the `record` commands use it. With ax-tool's
`--control-stdin`, a pause, a display switch, a settings change, a mute and a microphone switch go to the running
capture without a restart, and frames reach the socket as they land. A recorder without the command restarts that
capture. The OCR backlog, the summary and the collect run on the shared job runner (`@genesiscz/utils/jobs`) as
`progress` notifications. `stop` answers after them, or at once with `{wait: false}` and the job id.

The native recorder captures microphone and system sound by default. Its `session` mode writes 60-second
sound files alongside the screen recording, so sound continues when a frame piece restarts. Set `sources`
and `micDevice` under `capture.recorders.native.audio` to choose the inputs, or use `record start --audio`
to override the sources for one recording.

The microphone follows the call while the recording runs (`capture.recorders.native.audio.follow`, also in the Meetings
settings under Recording):

- `call` (the default): the microphone that Teams or a browser has open, else the default input of the Mac.
- `system`: the default input. `off`: the one the recording started with.
- `micDevice` wins while that device is connected. A device that goes away is replaced at once in each case.
- A Bluetooth microphone is used only while another app uses it. Opening it makes the headphones sound worse, so a
  recording never does that first. The microphone test (`tools meetings levels` and the settings) chooses in the same
  way, and names the microphone that it tests instead.

`show`, `sources` and `record status` name the microphones and why each one was used. The record keeps them as
`recording.microphones`. In the node REPL, a recording's handle has `audio.microphone()` and `on("microphone", ...)`.

When your voice stays 20 dB or more under its usual level for two minutes, the recording marks the stretch
(`recording.quietSpans`) and one silent notification says so. `capture.quietMicrophone` takes `notify`, `store` (mark
only) or `off`. A microphone that is quiet from the start is not found. The reasons and the numbers are in
[ADR 0124](../../docs/adr/0124-meetings-the-microphone-follows-the-call.md).

Set `capture.recorders.native.audio.mode` to `pieces` to save the fallback choice. In this mode one screen
capture per piece records the sound. The recorder also falls back to pieces if the sound session cannot
start, or if it fails again within a minute of a restart. It then tries the session again after 1, 2, 5 and every 10
minutes while the pieces record on, and changes back once the session hears every source
([ADR 0137](../../docs/adr/0137-meetings-the-continuous-sound-proves-itself-before-it-takes-over.md)). Both modes keep their `.m4a` files in `audio/`.
With `pieces` the microphone does not follow the call.
In `audio.jsonl`, `mutedSpans` marks intentional mutes and `lostSpans` marks gaps in the captured samples.

Peekaboo records one display at a time (its ScreenCaptureKit lock), so `displays: "all"` falls back to the main
display with a warning.

### Displays with a never-capture window

Some apps keep a window that is never captured (`NSWindow.sharingType = .none`) on a display; HazeOver keeps an
invisible 2 x 2 px one on every display. On such a display WindowServer draws every window again for each open
capture stream at every screen update. Measured on one Mac on 2026-11-22 (the median WindowServer round trip): 2.3
to 2.9 ms on a clean display with or without a stream, 4.8 to 5.6 ms with HazeOver and no stream, 8.5 to 8.9 ms with
one stream, and 13.5 to 18.3 ms during a meeting recording of three displays. A screenshot per second per display
with no open stream stayed at the base value, and so did the sound through the Core Audio tap. Real recordings of
three displays with HazeOver running (2026-11-22, two interleaved rounds): 3.2 to 3.8 ms with the fallback, 8.3 to
8.9 ms with streams, 3.6 to 3.8 ms with no recording.

So the native recorder reads those apps at the start (`ax-tool capture-blockers`, no grant needed) and follows
`capture.recorders.native.neverCapture.action` (Settings → Meetings → Recording, with the apps it may quit):

- `fallback` (the default): on a display with such a window the frames come by screenshot (2 fps at most, no open
  stream), and the system sound comes through the Core Audio tap when any display has one at the start. A clean
  display keeps the stream. Each screenshot passes through systemstatusd (the privacy-indicator daemon), which can
  answer slowly: on 2026-11-23 one Mac took 0.5 to 0.8 s per screenshot, and while its queue was full another app
  could not start a screen share. So ax-tool times each screenshot and stretches the interval to ten times that time
  (one every 30 s at most), and `record status` then says so in a line of its own.
- `quit`: the recorder quits the apps whose bundle id is in `quitApps` (HazeOver from its site and from Setapp by
  default) at the start and, with `relaunch` (default `true`), starts them again when the recording ends, a failed
  start included. The apps left get the fallback.
- `ignore`: the recorder streams as before; the recording's warning names the apps and their displays.

`record status` prints one line about it, for example `Never-capture windows: Dimmer on displays 1, 2 and 4. Frames
come by screenshot, the system sound through the audio tap.`, and a second line when it quit an app; `--json` carries
it as `captureBlockers`. Each capture (one per piece) looks for such windows again at its start, and the line lists
every app seen since the recording started: when the newest capture found none on screen (an app's window that comes
and goes, as Microsoft Teams' do), its frames come from the stream at no cost, and the line says so
(`streamReason` `no-window`). A capture that keeps the stream beside such a window (sound recorded inside the screen
pieces, or a reason ax-tool names in its own warning) adds a warning that names the reason. In the node REPL, `meetings.captureBlockers()` is `record blockers` and
`meetings.quitCaptureBlockers()` is `record blockers --quit`. A sound-only recording and the peekaboo recorder skip all of this. Known limits: the sound
path is chosen once at the start, a recorder that crashes after a quit does not start the app again, and a screenshot
shows the screen about a quarter of a second before it arrives.

The `recording` block of the record has a schema (`RecordingBlock` in `src/utils/meetings/record.ts`): `spans` (from,
to and stop reason: `requested`, `paused`, `failed`, `error`), `frames` and `bytes` (every frame in `frames/`, also
those of an earlier start), `displays` (id, name, frames), `backend`, `displayPolicy` and `warning`. Records from
before the schema still read. Three failed pieces in a row stop the recorder with `stopReason: "failed"`; any other
error stops it with `"error"`; both always write the stop and post "Screen recording stopped" once per failure
episode, for recordings a person started too, and the recorder process (`record run`) then exits 1. A recording
without a frame says so in its warning. `show` prints
the recording's state, frames per display, spans and warning.

### Who speaks, read from the call window

While a recording runs, a reader beside it looks at the call's window once a second and writes `call-readings.jsonl`
in the meeting folder: who is marked as speaking, who is muted and who is in the call, with the names as the app shows
them. It writes a row on each change, and one a minute without a change. It knows Microsoft Teams (the app) and Google
Meet (in Chrome, Brave, Edge and Arc), each by a table of the words and class names of that app (`lib/platforms/`).

- It only reads the accessibility tree (`ax-tool call-tree`, the Accessibility grant of GenesisTools.app). It takes no
  focus, clicks nothing, opens no panel and writes nothing to the call app.
- It finds the call by the app that uses a microphone (`ax-tool audio-inputs`, no grant). A browser also needs a page
  at the address of a call.
- "Nobody speaks" is an empty list. A reading that could not be made is `null` with its reason: `no-window`, `covered`
  (other windows hide all of it, and the page stops drawing then), `hidden` (minimized or on another Space),
  `read-failed`, `partial-tree` (the window shows a call and not who speaks), `no-marker` (the call is heard for a
  minute and nobody is marked, so the app uses a mark that this version does not know; the day log then names the
  class names that changed). `null` without a reason is a pause or the end of the recording.
- A read never holds up the capture. After three failures in a row it tries again every 10 s.
- `sources.recorder.observe.enabled` (on) turns the reader off, and `sources.recorder.observe.everyMs` (1000) is the time
  between two reads.
- The engine uses these readings where no other source answers. When Wispr Flow read the same call, its readings come
  first and ours fill the gaps it left (`global.sources.prefer.speaking`).

`tools meetings call-window` shows the same reading now; in the node REPL it is `meetings.callWindow()`.

### Can our own speaker marks be believed

Each recording checks its own marks after it ends. You do nothing for it.

```bash
tools meetings sources check last                # one recording
tools meetings sources check --since 2026-12-22  # every recording since a day
```

```text
3 recordings: 1 works, 1 without any mark, 1 without a call.
```

| Verdict | What it means |
| --- | --- |
| `works` | The marks agree with the sound, and the window was read for most of the call |
| `gaps` | The marks were read, and something is missing, wrong or not proved; the text says what |
| `silent` | The window was read and the call was heard, but nobody was ever marked: the app has a new mark |
| `unread` | There was a call, and its window gave nothing: an unknown app, a missing grant, an old ax-tool |
| `no-call` | The recording had no call |

- The check compares the marks with the sound of the recording, and name by name with the marks of every other source. Only
  another source can prove a name. When a call has few pauses, its sound cannot prove each mark, and the text says so.
- `--json` gives an entry for each recording (`verdict`, `problems` by code, `numbers`, `compared`, `failures`, `shape`) and a
  `summary` with the counts, the apps, the reasons of failed reads and the path of each saved shape.
- The command reads saved files and writes nothing. The result that the recording saved is in `evidence/call-marks.json`.
- To find a new mark, a recording keeps up to 8 trees of the call window (2 MB at most) in
  `evidence/call-window-shape.json`. Every word of the window is replaced, also inside a class name; only the call app's own
  words ("muted", "Leave") stay. `classes` counts how often each class name was there with and without speech while nobody
  was marked. The file goes away with the pictures (`capture.retentionDays`).
- `tools meetings config set sources.recorder.observe.keepShape false` turns these trees off. The check still works.
- In the node REPL it is `meetings.sourcesCheck({ since })` or `meetings.sourcesCheck({ meeting })`.

### What each source gave

A meeting can have several sources: Wispr Flow, our own recording, and others later. One of them gave the words. Every
other source fills what the first one did not see.

```bash
tools meetings sources last
```

```text
Words from Wispr Flow. Also: Our own recording. Not complete: speaking marks.

Wispr Flow (gave the words)
  Words: 412 lines, from 00:03 to 57:40.
  Microphone or call: Known for all 58 minutes.
  Speaking marks: Read for 41 of 58 minutes. The call window was covered for 9 minutes. No new mark was saved for 8 minutes.
  People in the call: 4 people.
  Sound: The microphone and the call, for all 58 minutes.
```

- The Meetings window shows the same on the Context tab, under "Sources". The block opens by itself when there are several
  sources or something is missing; the window setting "Open the sources of a meeting" changes that.
- A source that saves only changes can be silent while one person speaks. Ten minutes without a new mark count as not read.
- "Not complete" names what all sources together do not cover. A meeting without a known call app has no window to read, so
  its missing marks are not named there.
- In the node REPL it is `meetings.sources({ meeting })`. The text of a source comes from its own name and facts, so a new
  source shows up without a change here.

### Our own words

A recording that no other source wrote down gets its transcript from our own two tracks.

```bash
tools meetings transcribe last --dry-run   # the model, the minutes and the price
tools meetings transcribe last
```

- Each track is written down alone, and only where somebody speaks. So the side of each line is known: `Speaker 1` is
  the microphone and `Speaker 2` is the call. The engine separates and names the voices after that, as in every meeting.
- Where the microphone only hears the loudspeakers, it gives no words. The call's own track has them. The sound shows most
  of that echo. A microphone line that says the call's words while the call says them is the rest, and it goes too.
- The words become the lines only when no other source owns them. Else they are kept in `own-transcript.json` for
  comparison, and nothing in the meeting changes.
- The model is the local default of `tools transcribe` (`onnx-community/whisper-large-v3-turbo`). It needs the `local-hf`
  account (`tools ai config account add --provider local-hf --name local-hf`), and the first run downloads the model. A
  provider that costs money runs only when you name it with `--provider`, and the command asks first.
- Expect readable Czech with mistakes in names, terms and quick speech. On three recordings, ten minutes each, 35% to 39% of
  the words differ from what Wispr Flow wrote. Part of that is style: Wispr Flow writes `nějaký` where a person says
  `nějakej`. An hour of a meeting took 23 to 61 minutes on an M4 Max that
  was busy with other work (2026-12-22).
- A run that stopped goes on where it was: the finished pieces are in `evidence/own-words.json`.
- Lines with an answer, a name or a comment on them are never replaced by a new run.
- A sound file that cannot be read costs only its own words. The transcript, `--json` (`notes`) and the job say which side
  and which time are missing. When the file is back, `tools meetings transcribe` adds its words.
- The two tracks are also saved as one file in `audio/` (`two-channels-*.ogg`), because the voice comparison reads that
  shape. `audioRetentionDays` removes it together with the tracks.

After a recording this happens by itself, in the same background job as the engine's guesses. The job waits 30 minutes
for another source, and longer while a source has a meeting of the same time that is not linked yet. Then it makes the
words, once. It waits for power and for a running recording like every engine job (`engine.onBattery`). The settings:

- `sources.recorder.words.afterRecording`: `when-missing` (default) or `off`. Change it in Settings → Meetings → Engine, or
  with `tools meetings jobs set ownWords off`.
- `sources.recorder.words.language`: a code such as `cs`, or `auto` (the model decides each piece alone). Without it, a
  `global.language` that your settings file names. Change it with
  `tools meetings config set sources.recorder.words.language '"cs"'`, or for one run with `--language`.
- When no setting names a language, the sound decides. The model hears up to six stretches of speech on each side. A
  side that mixes languages is cut where the language changes. The words are Czech when the stretches do not show a
  language clearly. The transcript, the job and `--json` (`notes`) say when the words are not in the usual language. Only
  a local model can hear the language; a provider that costs money uses `global.language`.

A source that is linked later does not replace our lines, so no answer on them is lost. Its readings fill what our own
recording does not know ([ADR 0114](../../docs/adr/0114-meetings-a-list-of-sources.md)).

### Autostart

A recording can start by itself. Each source has its own switch, `sources.<id>.autoRecord.enabled`, and both are off:

```sh
tools meetings autostart on                      # when Wispr Flow records a meeting
tools meetings autostart on --source recorder    # when a call runs in Teams or Google Meet, without Wispr Flow
tools meetings autostart off --source recorder
tools meetings autostart status                  # each source with on or off, the watcher and the last failed start
```

In the node REPL it is `meetings.autostart("on", "recorder")`. The switches are also in the Meetings settings under
Recording. `on` starts the watcher, and the daemon starts it at every login while a source is on.

Every 15 s the watcher asks each source that is on, in the order of the source registry (`lib/sources.ts`), and takes
the first one that sees a meeting now.

- **Wispr Flow** answers with a meeting it has not ended whose live transcript changed in the last `liveWithinSec` (30).
  The watcher runs `record start --source wisprflow:<id> --yes`.
- **Our own recorder** answers with a call: an app of a known platform (Teams, Google Meet) uses a microphone. In a
  browser the page must be a Meet call, and the browser's window is read only while the browser uses a microphone
  (this needs Accessibility). The watcher runs `record start --yes`, so the calendar names the meeting.

One call gives one recording. When Wispr Flow's meeting appears while our own start already records, the watcher links
it to that recording, so its lines come in. The recording goes on until no source sees the meeting any more.

The watcher stops only the recordings it started. Silence never stops one, since a listener who stays quiet is still in
the meeting. Wispr Flow says itself when its meeting ends. Our own recorder says so when no known app uses the
microphone and the call window is gone, both for two looks. A muted app may give the microphone back, so the window
counts too, also a covered or minimized one (`call-readings.jsonl`, see above). When nobody can read the window
(`sources.recorder.observe.enabled` is off, or Accessibility is missing), the microphone decides alone after 60 s.

A start posts a notification (`notify`, default on). A start that failed (no grant) notifies once and is not retried for
the same meeting. A recorder that stopped on its own while the meeting runs (`stopReason: "failed"` or `"error"`) is
started again 2 min after it stopped, with `record start --meeting <id> --yes`, and every 2 min after that; the recorder
posts the notice. A stop the user asked for stays stopped until the call ends. A stop that failed keeps the watcher's
claim, so the next look stops it again. When Wispr Flow ended the meeting, the watcher links it again (title, end,
people) on each look until the record has an end, for up to 10 min. A recording without Wispr Flow has nothing to link.

## Items

A rule's finding is an item with a confidence and the rules that produced it. A person confirms or rejects it; only
confirmed items change a transcript. With `--with-suggested`, proposed terms apply at
`global.suggest.terms.applyAbove` and speaker suggestions at `global.suggest.applyAbove`. Both default to 0.7.
Items without a confidence, such as a person's own correction, also apply. A speaker range built on the user's
answer (its rules include `user`) names its line plainly at any confidence. A range an agent stated (`items add`)
takes part at any confidence, so the order below decides its line, but under the threshold the line shows it as a
guess, `[Name: 60 %]`, as a rule's range under the threshold shows: only a confirmed range or the user's answer makes
a name plain. A guess for a person whom another range on the same line names at or above the threshold shows the
plain name, and so does a guess for the person the line's source label (or its rename) already names, unless a label
item says the label tracks no one person. A range owned by an open speaker question stays a guess until answered or
confirmed.

When several ranges cover one line, one order decides its name in every reader (the transcript, `look`, the polished
file, the naming pass): a confirmed range first (a person's later decision replaces the earlier one), then a range built
on the user's answer (its rules include `user`), then one an agent stated, then a rule's automatic range, whatever
their age. Within one kind the higher confidence wins, and the later range only on a tie
(`src/utils/meetings/range-strength.ts`).

`tools meetings thresholds <meeting>` lists the effective thresholds, their global values, defaults and sources.
With the default settings, a 79% term applies. Preview a higher cutoff to see where the term would stop applying.

```sh
tools meetings thresholds <meeting> --set term.applyAbove=0.8 --preview
```

Add `--json` for the before and after states, line times, text and reasons. The preview compares fresh automatic
findings using the meeting's available evidence and preserves decisions and manual items on both copies. It plans in
the mode that `finish` uses for the meeting (`tools meetings mode <meeting>`). The first preview of a long meeting reads
its recording, which takes about a minute; in the window, each change after it takes a second or two. A preview never
listens for the voices itself: when no `finish` heard the recording yet, it says so and names nobody by the sound. Omit
`--preview` to save the named settings globally in one write. In the window, open **Context → Thresholds…**
to compare draft values on that meeting. **Save globally** stores only the changed settings.

Suggest uses the linked source's title and transcript clock when it looks up attendance, including for a renamed
copy. Unavailable platform attendance produces a warning, skips E2 and saves the other suggestions. If several
Teams chats match, the warning shows the first three by last cached call, with the full ID, chat participant
count and attendance command for each. Select a known chat with
`tools meetings suggest <meeting> --attendance teams --attendance-id <threadId>` or the REPL's
`meeting.items.suggest({ attendance: 'teams', attendanceId: '<threadId>' })`. Invalid input and unreadable or
malformed attendance files still fail.

- `speaker-range`: lines of a label that belong to someone else. RA (Teams attendance) names the people in the call
  as candidates, or the one person left; R1 and R5 mark a goodbye the label keeps talking after, R13 when another
  label answered it, R14 when it echoes another label's goodbye.
- `speaker-range` from the `evidence` rules: E1, the audio channel (the user's microphone is always the user; a line
  where the microphone wins below 90 % asks to listen first), with E3 (the platform's speaking indicator) and E4 (its
  live name, overruled when attendance says that person was not in the call). A range holds only consecutive lines of
  its label that carry its finding; a line without one closes it.
- The audio energy (only with a calibrated channel layout) beats the coarse live segments: 90 % or more on the
  microphone is the user (0.85, or 0.75 where the segments said the call; E3 and E4 never overrule it), 10 % or less
  is never the user. Where the segments are mixed (neither channel holds 90 %), 70 % or more is the user (0.55, to
  ask) and under 50 % is not. A line no segment covers is the user only at 90 % or more.
- Channel calibration compares the median left-channel RMS share of microphone tags with that of call tags.
  It skips intervals tagged as both. A difference of at least 0.30 identifies the microphone side in either order.
  Change it with `tools meetings config set global.speakerLabels.channels.minSeparation <fraction>`.
  When too few tags qualify, Wispr's stereo order can identify the microphone if loud windows on both sides
  show separation. `tools meetings acoustic collect <meeting>` refreshes the saved layout and acoustic evidence.
- The label's own voice: a label the platform named after a person (`origin: platform`) is that person's voice. The
  rules do not move its call lines to another person, even when E3 and E4 both name someone else. A mixed line under
  it stays with that person when E3 shows only that person speaking, unless 80 % or more of the energy is on the
  microphone (then it is the user's). R17: when such a person talks under their own label within 10 s of another label's line, and E3 shows them
  and one other present, the line is the other's (0.65).
- A silent call channel: where the call's channel stays at its noise floor for 5 min or more while the microphone
  hears speech, and two labels talk there (or E3 shows others speaking), the call played through the room's speakers
  and the microphone carried every voice. E1 and the energy say nothing there. R19: the label with the most sure
  microphone lines where the channels work (leading the next by 1.25 times) stands for the user there (0.5, to listen).
- R18, a second person in the room: a platform-named label that holds a quarter or more of the sure microphone lines
  (30 at least) and call lines of its own carries someone else on the microphone. Its microphone lines name the people
  in the call as candidates (0.4); the user's sure microphone lines are capped at 0.7 and asked, and a line under 90 %
  stays its label's.
- When the source favors the microphone but measured energy favors the call, a platform label stays open with known
  people as candidates. The conflict alone confirms nobody; the range asks for listening.
- A stuck speaking indicator: E3 showing the same one remote person for 6 min or more while a third of the lines are on
  the microphone is ignored for that stretch.
- R20, swapped labels: in 5 min windows of a calibrated recording, the user's label sits on the call's channel (median
  microphone share 0.3 or less) while one platform-named label sits on the microphone (0.7 or more) for 10 min or
  more, and the two read the other way elsewhere in the call. The recorder swapped their names there: the other
  label's lines are the user's and the user's label's lines are the other person's, one item each over the stretch
  (0.5 plus half the gap of the two medians, at most 0.9). R18 and the per-line rules leave those lines alone.
- `join`: a word cut between two lines ("dot" + "áhnu"), or one sentence cut between two whole words: a `joined`
  value with a space ("jsem zvědavej") keeps the space.
- `term` from the word check (rule `unknown-word`, 30 % without a strong proposal): a word no dictionary layer knows.
  A one-edit match to a scoped term also spoken correctly, or a stronger acronym spelling observed in this meeting,
  supplies a proposal at 80 %. Weak matches stay in `evidence.candidates`. A word said on purpose
  gets no item, and neither does a word heard once with no proposal, unless it reads as an acronym or a code name
  (`global.suggest.words.minOccurrences` at 1 lists and asks those too; `evidence --raw` lists every unknown word). A
  run closes the open term items of the word rules that it does not make any more (ADR 0134). Said on purpose is
  a word family heard in two or more forms (`wordFamily`, the first four letters of the stem after one
  Czech prefix: "mokovaný", "namokovat", "nemokovaný"), or a Czech form of a known English word ("mokovat" from
  "mock"). A `keep` entry covers every form of its family.
- `term`: a misheard term and its proposed spelling, a passage read aloud from a context file (its quote and line),
  or a spoken path or identifier (its meaning after the words). A context file is read as the meeting saw it: when it
  changed or was deleted after the meeting, from its last git commit before the meeting's end; `suggest` warns when no
  copy is left. For an explicit saved version, use `context add <meeting> <file> --before-meeting` (the last
  committed version before the meeting start) or `--rev <sha>`. Later reads use the saved text and commit for
  `evidence --raw`'s `terms.documents.readAloud` and `terms.documents.identifiers`. With `global.suggest.restatedIdentifiers` at `skip` (the default), a plain code name that only writes
  the said words in code form ("entity data", `EntityData`) gets no meaning; a path, a member chain or a CONSTANT_CODE
  still does. `mark` adds them all.
- `label` (`meaningless: true`): the label tracks no one person from `fromSec` to `toSec`. The rules see its lines
  there under a label that names nobody, and the transcript marks each such line no range or join gives a voice as
  `[nejasné: "<label>"]`. Its outcome is the lines it marked, or shadowed when ranges gave every line a voice.
- `question`: something to decide by ear (`about`: speaker, term or text), with its time range, `choices` and the
  items it `decides`. Answering it confirms each decided item with the answer (a range's speaker, a term's
  spelling); "none of these" rejects them; a skip leaves them as they were; "Several voices" cuts it at each line inside it and, in a line of 3 s or more, at each change between the microphone and the call (half-second energy windows); each part shows its words and plays only its own audio. Two remote voices in a row stay one part. With nothing to cut, the question stays open. A speaker question shows the words of its span and plays only that span, from the tone on.

### The opened meeting and the call timeline

`OpenedMeeting` in `lib/opened-meeting.ts` opens a record once and gives, read lazily and once, the linked source and
its meeting (the first source block that names a meeting, `sourceRefOf` in `lib/sources.ts`), the evidence with the
speaking readings dropped on a platform without an indicator, presence with the user under their own name, the energy
share, the silent call stretches, the dictionary, the summary points and the word check. Reading never writes the
record: `collect` (platform, attendance, channel layout) and `calibrate` (`evidence.channels` with `callSilent`) are
the explicit steps. They are methods, not commands: `new`, `link` and `record stop` run them, and `suggest` runs them
when their facts are missing. suggest, evidence, `evidence --raw`, attendance, speakers stats and items open meetings through it.

`CallTimeline` in `lib/call-timeline.ts` owns the transcript clock: second 0 is the source's `recordingClock`, else
the clock the recorder stored from it at `record stop`, else the record's start. It loads stays from a platform
(`MEETING_PLATFORMS`) or from a file in a platform's export format (`MeetingPlatform.attendanceFile`), names the user
once and stores stays and sections once. A new platform with an export format is one `attendanceFile` reader.

### Transcript lines and the corrections pipeline

`src/utils/transcribe/lines.ts` is the one place that knows a transcript's lines. A line's address is its index in the
source transcript plus its start. A line ends at the next timed line's start, at least 1 s on, and the last one 5 s
on. The line at a time is the one starting within 0.5 s of it; two such lines (Wispr times whole seconds) are reported
as ambiguous and never guessed. Heard words match whole words only, in any case (Czech letters too), with diacritics as
written and any run of spaces: "Ada" never matches inside "zadání". The spot where words are said is estimated from
their place in the line, and a word's clip is cut around that spot.

`correctTranscript` in `src/meetings/lib/transcript-corrections.ts` is the corrections pipeline. It takes the
record's decided items (with `--with-suggested`, also those at `applyAbove`), the dictionary and the open questions,
and applies them in one order: joins, ranges, open speaker marks (on the source label, never on a line a range or a
join already voiced), renames, quote and meaning marks, term fixes, the dictionary, open words. It returns the lines
and one outcome per item: applied (with its lines), not found, ambiguous, or shadowed by another item. A meaning is
wrapped in backticks once, also when it was stored with its own. `ledgerEntryFor` is the corrections-ledger entry of a
confirmed term or join, for every path that confirms one.

The rules are one documented enum, `MeetingRule` in `src/utils/meetings/rules.ts`. Two rules that reach the same item
merge into one, with the confidence 1 − (1 − a)(1 − b), at most 0.95.

Findings that stay separate items can agree too. With `global.speakerLabels.fusion.mode` `independent` (the default),
a speakers pass records what a labeler found beside an agent's one-line range for the same person, and a voice match
that led a rival beside a calibrated seat name (`evidence.agreeing`). The transcript and the question picker then read
the range's confidence together with that agreement (`fusedConfidence` in `src/utils/meetings/range-strength.ts`):
once per kind of evidence, 1 − (1 − a)(1 − b), at most 0.95. An agent's 50 % guess that the voice backs at 0.6 shows
the plain name, and the agent's own confidence stays in the record. Three things never add up: findings from the same
evidence (the seat, the channel and the energy all read the audio levels), a voice match with no rival or with a lead
under `global.speakerLabels.fusion.voiceMargin` (0.15), and a rule's range that named the person before the agent
stated it. `off` keeps every finding's own confidence. `global.speakerLabels.seat.retire` says when a pass sets aside
a seat name that the calibrated share no longer supports: `calibration` (the default) on the share alone,
`contradicted` only when another range or the speaking indicator names someone else on the line. Change either with
`tools meetings config set`. `scripts/benchmarks/meetings/speaker-precision.ts` measures both on the lines people
decided, on a scratch copy of the store (`docs/adr/0050-agreeing-evidence.md`).

### Which items become questions

Only what is unsure and matters (Martin, 2026-11-02: "just on those which are really important and not sure of"):

1. Confidence under `global.suggest.listenBelow` (0.6). A mixed channel alone is no reason to ask.
2. A speaker range needs more than 5 words that are not all fillers, and 15 words or a decision or action word
   (`src/utils/transcribe/importance.ts`). A term needs two occurrences, an identifier, a person's name from the
   summary, or a decision in its line; any other low term is only marked in the transcript. An unknown word with
   nothing proposed needs an identifier's shape (`OpenAI`, `CTOčko`), or two occurrences with a capital that no
   sentence start explains (a name). A lowercase unknown word is speech (a colloquial form or slang): it stays an item
   in `items`, and gets no question and no mark in the transcript. One line gets at most one such question.
3. A goodbye or attendance range is dropped when finer audio-evidence items cover 80 % of it.
4. Speaker questions cluster only for the same single label, exact range and clip times, and choices.
   Separate neighbouring passages stay separate.
5. Priority = (1 − confidence) × impact × reach. Impact is log2(1 + words), +3 for a decision word, +3 when the
   range cites a summary action item or decision (`global.summary` headings), +2 when the answer moves an action's
   owner. Reach counts the questions with the same signature (top two choices and the people present). One
   unsure question usually scores 1 to 3, a cluster 6 or more. A question an agent adds takes `priority` on the same
   scale, so suggested and added questions sort in one order and `minPriority` means the same for both.

A meeting has at most `global.suggest.questionCap` (12) open questions, whatever the number of `suggest` runs. A question
about a whole voice is the exception: only the open questions about whole voices take its place, so a meeting with one
open word question and a cap of 1 still asks about a voice (`docs/adr/0131-meetings-a-run-asks-its-own-questions-afresh.md`).
`listen` asks by priority, at most
`playback.listen.roundCap` (12) per round and none under `minPriority` (0.5). A split
uses no budget: its parts come next and share their parent's unit, so the header shows `3/12 · part 2/4`. Each
word answer settles its look-alikes: the questions with the same heard words and choices that decide exclusively global terms ("settled by the answer to i7"); the `answered` event lists them in `settled`, and an undo
reopens them (`reopened` with `also`).

A speaker answer names only what its clip plays. A question about a long stretch plays one part of it
(`playback.listen.longestClipSec`, 30 seconds), so the range is cut there: the played lines get the name, and the
others keep their guess in a range of their own (`evidence.notPlayedBy`). The row says it before you answer ("It names 3
of 8 lines, the ones its clip plays"). When the question is about one whole voice, the voice's other lines take the
name as a guess: one heard line gives 67 %, three give 80 %. No other question and no other range changes. The
decision is in `docs/adr/0116-meetings-an-answer-names-what-was-played.md`.

#### Answers from before this rule

Until 2026-12-22 an answer named every line of its question, raised other ranges with the same label and settled other
questions. `items recheck` finds what is left of that and what today's clip of the question does not play. It writes
nothing. `items recheck --apply` takes it back:

- A line outside the clip loses the name. It has its guess and percentage from before the answer, in an open range
  (`evidence.notPlayedBy`). A guess of 70 % or more shows as a plain name, as every such guess does. The played lines
  stay confirmed under the same decision.
- A range that the answer raised has its state from before the answer, when nothing changed it since.
- A question that the answer settled is open again, when none of its lines has a decided name. A question whose own clip
  plays none of its lines is open again too.
- A line that a person decided in another way stays: an assignment, a later decision, a voice sample they played and
  named. An agent's assignment is no such decision.

Look at the preview before you apply it. No answer says how long its clip was, so the recheck uses the length that is
set now (`playback.listen.longestClipSec`). The clip of a speaker question was not cut before 2026-12-22, so a person
who listened to all of a long clip heard more than the recheck keeps.

It reads the decision journal, so a decision from before the journal stays as it is. A meeting whose transcript does
not read is listed as not checked, with the reason. The voice library does not change: a sample of a line that is a guess
again supports no name while the line is open. Before it writes, it copies the records, the journals and the voice
library to `<genesis-tools>/backups/meetings/<time>-items-recheck/`. Each changed meeting gets one journal entry
(`answer-recheck`) with the same token, and `items recheck --undo <token>` gives back every item in all of them. A
meeting where somebody decided one of these items since keeps them, and the Undo names it and exits 1.

"Enough for now" ends the round; the rest stay marked in the transcript.
Through the service an answer can leave its look-alikes open: `decision.apply` with
`{ kind: "answer", question, answer, lookAlikes: "leave" }` decides the question and what it decides, nothing more
(the window's "Only this question" in its "This also affects" sheet). `listen` always settles them.

The round is one module, `ListenSession` in `lib/listen-session.ts`: which question comes next, the budget, each
decision as per-item changes with their inverse, look-alikes, the answer log and the ledger. A `ListenAdapter` asks
the person: the terminal (clack and audio, in `commands/listen.ts`) or `GivenAnswerAdapter` for `--answer`.

A question is `Q<n>` to people: the n-th question of the record, as listen's header and the polished file number it.
`items` shows the number in its `Q` column, and `confirm`, `reject` and `listen --item` take `Q12`. `items add` warns
about a question whose text repeats another open question, one that decides no item, and one with no priority. The answer
to a speaker question that decides no item names the lines that start in its range, or the line running at its start when
none does. When no line is there, the answer is refused and the question stays open. It also
warns about a term fix (`at` and `proposed`) whose screen spells it otherwise: of the frames within 60 s, an OCR line
that sounds like the heard words or the fix (85 of 100 or more) while no line near it shows the fix, give or take case,
accents, separators, a longer word around it and a Czech ending (`i3: the screen at 01:10 shows "ContentRows" (…), not
"ContentRoes": look at tools meetings screen <meeting> --at 01:10 …`). Every door that adds findings warns alike (the
CLI, the REPL's `meeting.items.add`, the decision inbox): the check runs in the decision journal's `add`.
A word question finds its heard words as whole words (`TranscriptLines` in `src/utils/transcribe/lines.ts`), so
"Ada" never matches inside "zadání"; its clip is cut around the spot the words are said, and two questions on the
same words over the same range take the first and the second occurrence, each with its own time and line.

A confirmed term or join is also written to `~/.genesis-tools/meetings/corrections.jsonl`. `items suggest` reads it:
a spelling fixed "everywhere" in another meeting of the same project becomes a term item again (rule `fixed-before`).
It is applied where a sure term is (confidence 0.95) only when a person gave it or two items confirmed it, the ledger
holds no other spelling for the same words, and the word check does not know the old one. Else it is a proposal at
0.65 that nothing applies by itself. A dictionary `keep` entry, and a person's rejection in the project, stop it.
One confirmation proposes nothing when both spellings are ordinary words ("form", "from") or forms of one word, because
such a fix belongs to its own sentence.
`global.suggest.fixedBefore false` turns it off.

### Speaker candidate scores

Each speaker range the rules make carries `evidence.candidateScores`: one entry per person the voice could be,
`{ speaker, confidence, lines?, evidence: [{ kind, rule?, lines?, against? }] }`, best first (`lib/speaker-scores.ts`).
A speaker question's choices show them: `rows` and the Meetings window as each choice's `confidence`, `listen` as
`72 %` beside the name. A term keeps its own `evidence.candidateScores` (`{ term, confidence }`).

- The range's speaker keeps the rule's confidence, so one choice never shows two numbers. A range without a speaker
  gives its confidence to its candidates; the label's own person gets no score there, because the rule says the voice
  is not theirs.
- The other people share what is left by weight, per share of the range's lines: the user's microphone holds the line
  (1), E3 shows them speaking (0.5), E4 names them (0.1), they are in the call (0.2, never for the user, who is always
  in their own call), an agent's range over the same lines names them (2 times its confidence and overlap, the
  polish). A voice the roster does not list keeps 0.2, or 0.05 when attendance is known.
- Rule R17 counts against a person: a line where they talk under their own label within 10 s is the other side of
  that dialogue, not their voice, so that line's share is taken off their weight. Their score lists it as `timing`
  evidence with `against: true`. Until 2026-11-13 this timing counted for the person (weight 2, read as one voice cut
  into two labels), which contradicted R17.
- The evidence kinds are `voice`, `roster`, `timing`, `polish`, `directory` (the people directory folded two names of
  one person into one candidate) and `answer` (an answer raised the range; the others then keep their proportions).
- A person with no evidence gets no score. A question over several ranges shows a name's lowest score, and none when
  one range does not score it. A range suggested before the scores existed shows a number on its speaker only.
- Checked on 2026-11-10 on the two recorded meetings with answers: 62 fresh engine ranges whose lines an agent's
  confirmed range or an answered question names. The suggested speaker was right in 26 of 36 (mean confidence 0.69).
  The top-scored name is right in 39 of 62, and in 14 of the 26 ranges without a speaker, which had no number before.
  The other names' scores hit about as often as they say: a mean of 0.04 hit 7 %, 0.18 hit 26 %, 0.36 hit 31 %.
  Change a weight only after the same check.

### Context documents: quotes and meanings

The meeting's context files and notes feed two term rules (`@genesiscz/utils/transcribe/doc-match`). Each item is
bound to its line (`atSec`), so it never changes the same words elsewhere.

- `read-aloud`: a passage that says a document line in order, densely on both sides (a reader may skip its code
  spans), with three prose words at least. The item's `quote` holds the line; the transcript shows its exact text
  instead of the misheard words, as a quote block in Markdown and in quotation marks elsewhere, with the source
  (`(čte z WikiProposals, ř. 33)`, from `languages.<global.language>.render.readAloudLabel` and `lineLabel`). The dictionary does not
  touch the quoted text.
- `spoken-identifier`: two or more words that say a document identifier in order ("employee only" for
  `employeesOnly`, "administration CMS schema" for `/administration/cms/schema`), or one path segment after "lomeno"
  or a slash (`/{type}`). A comma between the words ends the run. The words stay; `meaning` names the identifier,
  shown after them. An identifier is marked at its first mention and again after two minutes without one.

## People

The people directory answers "who do we know" from every place a person is named: a meeting's participants,
attendance, calendar attendees, speaker renames and assignments; the projects' paired people (`projects.<p>.match.people`);
Contacts (`contacts.search`, under GenesisTools.app's Contacts grant); and the people book,
`~/.genesis-tools/meetings/people.json` (`{ version: 1, entries, merges, hidden }`: people added by hand, merges,
hidden people). One person is the same email, or, when either side has no email, the same name tokens (`nameKey`:
"Dana Exámple" and "dana example" are one person). A record is read again only when its file changed.

- **Ranking** for a meeting and a moment (`people --meeting <m> --at <time>`, the Meetings service's `people.known`):
  the people in the call at that moment, then that meeting's people, then other meetings by count and recency, then
  Contacts, then the people book. Nothing is preselected.
- **Merges** are aliases in the people book. No meeting record changes, so `unmerge` undoes a merge fully. Every reader
  of a meeting resolves a name through them (`meetingNamer`): the transcript in each format, the window's lines and
  chips, a guess mark, the parts of a split line, and the labels of a speaker choice in `rows` and `listen` show the
  merged name, one choice per person. A choice keeps the stored name as its value.
- **No stranger question on a settled line.** The voice's "does not sound like the seat's person" is not asked for a
  line at least 90 % on the microphone that the seat gives to the only person in the room, nor for a filler of three
  words or fewer (`strangerSettled`): the seat's own label stands there.
- **A question can carry the asker's proposed answer.** A `question` finding of `items add` takes `"proposed": {
  "answer": "Ann Lee, then Bob Roe", "from": "But we should" }` (a name alone works too). `rows`, the window and
  `listen` show it first as the suggested choice; the voice model's pick is then a candidate with the hint "voice
  model". Picking the proposal confirms the line with both voices, the second from the `from` words.
- **Typed answers.** `listen <meeting> --item Q2 --answer "cafe"` selects the exact offered spelling
  when a single choice matches after case, accent and sentence punctuation differences. Other term
  text becomes a comment. Add `--spelling` to replace the term with new wording. A single first
  or last name works when unique in the meeting. Ambiguity leaves the question open and lists
  the matches. An informational prompt after a successful relay is separate from the save.
  Only adoption by the person can give the answer human authority.
- **One line, two voices, from the command line.** `listen <meeting> --item Q8 --answer "<A>, then <B>"
  --split-at-word <n>` confirms the line with both voices in order, the second from word `<n>` (the first word is 1;
  repeat the option for a third voice; the journal action carries it as `splitAtWords`, zero based). An answer names a
  person by the current name or the stored one, and stores the current one, so two names of one person are never two
  voices.
- **One speaker per line in every view.** The window's transcript and `transcript` read one result
  (`correctTranscript`). A line a person assigned carries no suggestion, so the window's chip, which draws a
  suggested name first, shows the assigned person too.
- **Assignments** (`people assign`, the decision journal's `assign`) live in the record as `speakers.assignments`,
  one per source label and stretch. A line that is named alone (`--line`, or `--from` without `--to`) is that line only,
  also when the next line of the same label starts within half a second: the entry then keeps the line's address. When a
  time fits two such lines, nothing is saved and the answer names both, as `--line 12:34#41` takes them. A later assignment over the same lines wins over an earlier one and over a
  confirmed speaker range. The journal keeps each one's before and after, so its token undoes it; one changed since is
  refused with `[item-changed]`. Its plan names the other stretches it may reach: the same label inside the hint range
  around it, or in the sections with the same people present, never "sounds the same". The window lists them unticked,
  so its default saves only the stretch the user chose. A stretch that covers lines a person's own answer gave to someone
  else is said as a conflict in the plan (`warnings`, and `answered` on each other stretch), in the window's sheet
  before it saves, and again by `people assign` when it saves.
- **Several voices** (`people assign --several`, [ADR 0115](../../docs/adr/0115-meetings-several-voices-on-a-line.md)) is the
  same decision without a person: one `speakers.assignments` entry per line, with `several` and the line's address. The
  line then shows `several voices` and no name, whatever an earlier answer, a confirm or a guess says there; its
  neighbours keep theirs. It teaches no voice and names no voice group. A person's later direct answer about that one
  line, the last answered part of a "Several voices" split, a confirm of its own range or a new `people assign` takes
  the statement back.
- A rename to a name another label holds already is planned with the warning that both labels become one person.
- `listen`'s typed answer completes from the record's people, then the directory's people for the meeting, then the
  dictionary. It never reads Contacts.
- Settings: `global.people.sources.contacts` and `global.people.sources.calendar` (both `true`). A refused Contacts
  grant is a reason in `sources`, never an empty list.
- A `people.json` that is not JSON reads as empty, and the next write moves it aside to `people.json.broken-<time>`.
  A value this build cannot read (a newer build's) is kept and written back.

### Voice library

`tools meetings voices` lists each person once across projects. Use `--person <name>` to filter, or choose one scope with `--all`, `--project <name>` or `--meeting <id>`. A meeting view includes its attendees even when they have no confirmed sample. `voice` is an alias for `voices`.

```sh
tools meetings voices samples "Finch Example" --project harbor --json
tools meetings voices quality --person "Finch Example" --project harbor
tools meetings voices play "Finch Example" --sample "$sample_id" --no-start --json
tools meetings voices move "Finch Example" --sample "$sample_id" --to "Wren Example <wren@example.com>"
tools meetings voices undo "$correction_token"
tools meetings voices reject "Finch Example" --sample "$sample_id" --reason bad-audio
tools meetings voices recheck
```

Take `sample_id` from `people[].samples[].id` in the first command. Each `vs_` ID follows the clip through a move or a change in list order. Playback checks the recording hash. With `--no-start` it prints the source track, file, channel and seconds in JSON. Without that flag it plays the clip. Quality groups show the independent sample count and cosine scores for compatible recordings. An outlier is a clip to listen to. Temporary evidence from a speaker suggestion pass has no sample ID.

Moving a clip blocks its former owner from learning that line again. Use `wrong-person` to reject the current owner, or `bad-audio` or `several-voices` to reject the source for everyone. Move, reject and remove return the correction token that `voices undo` accepts.

A voice correction (`voices move`, `reject`, `remove`, `rename`) opens the guesses that rest on the sample. Such a guess stays on its line with its percentage and the mark that a person should check it, until a run compares the voice of that line again: the run replaces the guess, or takes it away when the samples that are left do not give the name. A meeting whose voices are saved gets that run by itself; in another meeting the guess stays open until you start one. A sample that the engine counts for nobody opens only guesses from before the engine checked samples. The correction writes one decision-journal entry in each such meeting under its own token (`voice-correction`, with the item ids in `reopened`). `voices undo <token>` reverts the library and puts the guesses back as they were; its result names the meetings in `restored`. The Undo of an answer, or another answer to the same question, takes the samples of that answer back and opens the same names in other meetings, under the token of that decision.

A name that an agent confirmed from the voice alone is a guess that rests on the person's samples ([ADR 0118](../../docs/adr/0118-meetings-agent-confirm-rests-on-samples.md)). When a sample of that person is rejected, moved or deleted, every such name that was confirmed while the person had the sample is a suggestion again (`confirmed: true` in `affected`, `reopened` in the journal entry), and the next guess run decides it. A name that a person confirmed stays, and so does one with another support: another rule, an agent that stated the name itself, or the speaking mark of the call. `voices recheck` finds the names that corrections made before this rule left behind, and writes nothing. `voices recheck --apply` makes them suggestions again. It first copies the voice library, the records and the journals to `<genesis-tools>/backups/meetings/<time>-voice-recheck/`, and prints the `voices undo` command.

`voices merge <person> <into>` is the same command under the name of what it is for (two voice owners of one person become one; a move that finds two owners of the name says so). `voices rename <person> --to <person>` names all of a person's samples again and refuses nobody, so it fits two spellings of one person (`alice.example` and `Example Alice (QT)`). Without `--yes` it prints what it would do and writes nothing. When the people list knows the target, the rename is a people merge of the two: the samples stay as they are, both names group as one voice owner, and `people unmerge <token>` splits them again. A new name re-keys every sample of the person as one voice correction, which `voices undo <token>` reverts. `--json` prints `mechanism` (`merge` or `rekey`) and `undo` (the method and token).

```sh
tools meetings voices rename "alice.example" --to "Example Alice (QT)"
tools meetings voices rename "alice.example" --to "Example Alice (QT)" --yes
```

The voice library joins two owner names only through an explicit people merge, even when the people list already shows them as one person by name. When the names of two listed owners have the same words, or one is a single word that only the other name has (`maybe: true` in the JSON), `voices` and `voices samples` print the merge that joins them, and `--json` carries it in `mergeHints[]` (`owners` and `command`). `people merge` accepts two spellings that the people list joins by name and keeps them as typed, so the voice library groups their samples.

`voices backfill` cuts no sample from a line whose voice other answers, or lines named by ear, give to another person. A
range that was decided before the engine wrote its voice into the record says nothing by itself, so for a meeting with
such ranges the backfill first hears the whole recording (minutes per meeting, also with `--dry-run`). It changes no
decided item.

The answer of a speaker question teaches the sound of its line. When a second voice or a silent edge is in the line, the
sample is cut from the longest clean part of the voice that leads the line, 1.5 seconds or more, and `voices` plays and
lists the seconds of that part. The other side of the recording must be silent in that part, and it may speak in the
rest of the line. Such a sample helps guesses only and never applies a name. When nobody clearly leads the line, or the
clean part belongs to another voice, the answer teaches nothing. The decision is in
`docs/adr/0100-meetings-sample-from-the-clean-part.md`.

An answer about several lines names and teaches the lines that its clip plays, and not the lines of other people between
them. A question about a whole voice plays the longest clean sample of the voice, up to 15 seconds, and the answer
teaches that sound alone. A sample that an earlier version cut from a line between the decided ones supports no name. `voices` and the window mark it
"Its answer was about other lines", and you can remove it. The decision is in `docs/adr/0101-meetings-answer-teaches-the-sound-that-was-heard.md`.

A voice guess (a name with a percentage that nothing applies) may also learn from samples that a person saved without
an answered question. `meetings.voices.guessFrom` chooses which ones, for the whole library:

- `answers` (the default): none. Only answered questions and confirmations teach, as before the key existed.
- `enrolments`: also the samples a person enrolled by hand (`voices add --confirmed`).
- `assignments`: also the lines a person named by ear (a line assignment). `voices backfill` cuts such a line into a
  sample only where a finish run's sampler hears one voice in it, or in its clean part (it runs the finish's recording
  stage, which takes minutes per meeting). The sample's origin is `assign`; its learn receipt names the assignment (`a<n>`) and the
  journal entry that gave it. An agent's assignment gives no sample.

These samples never give an applied name and never enter the strict library tier, and a meeting never learns from its
own recording. A sample of an assignment counts only while the assignment stands as the person gave it: an Undo, a new
person for the line, or a later assignment over it makes the guess tier refuse it (`assignment-changed`), and `voices`
still lists it. The decision and its measured effect are in `docs/adr/0079-meetings-person-samples-as-guesses.md`.

```sh
tools meetings config set meetings.voices.guessFrom enrolments
tools meetings config set meetings.voices.guessFrom assignments
tools meetings voices backfill --project harbor
tools meetings config set meetings.voices.guessFrom answers
```

`meetings.voices.wholeVoices` decides whether an answer also teaches the whole voice that it names. A finish groups the
lines of a recording by voice, and one voice can hold minutes of speech although no single line of it is clean enough
for a sample.

- Not set (the default): only where nothing else carries the answer on. That is in a meeting without a project, which
  saves no voice sample, and about [a voice of several meetings](#one-question-for-a-voice-of-several-meetings).
- `off`: no. An answer teaches the sound of its clip alone.
- `answers`: a voice of 30 seconds or more that an answer names helps guesses in other meetings. Only an answer in the
  window, on the command line or to an approved request counts. An answer in the `listen` session, a line named by
  ear, an agent and a guess teach no whole voice.

A project can have its own value (`projects.<name>.voices.wholeVoices`). It decides for the project's meetings both
whether they teach and whether they guess from whole voices. A meeting without a project follows the general value.

Unless this is `off` and `meetings.voices.witnesses` is not `teach`, a finish and a run of guesses keep the long voices of the
recording in the meeting's folder (`evidence/heard-voices.json`).
For a meeting finished earlier, `voices backfill <meeting>` hears it once, which takes minutes. The sample itself is
never saved: each read works it out from the answers of the record, at most one per person, side and meeting. So an Undo
retires it at once, and so does an answer or an ear-named line that gives the same voice to another person. The voice
library's file never holds one, so `voices` does not list it, and an older GenesisTools ignores the kept voices. The
decision and its measured effect are in `docs/adr/0094-meetings-whole-voice-of-an-answer.md`.

```sh
tools meetings config set meetings.voices.wholeVoices answers
tools meetings config set projects.harbor.voices.wholeVoices off
tools meetings voices backfill --project harbor
```

`voices remove <person>` forgets samples, so a later eligible backfill can recover them. For a numbered selection, give the project and its one-based sample number. Omitting the number selects all of that person's samples in the project. When several projects or people match, use a project or a stable ID. To inspect and confirm a removal across invocations, pass the returned `planToken` with the same selector. A change to the selection or revision makes the plan stale. An all-project bulk removal requires this preview.

```sh
tools meetings voices remove "Finch Example" --project harbor --sample 1 --preview --json
tools meetings voices remove "Finch Example" --project harbor --sample 1 --plan-token "$plan_token"
```

In the node REPL, browse with `meetings.voices({ scope: "project", project })`. Its methods also work without opening a meeting.

```js
const { people } = await meetings.voices.samples({ person: "Finch Example", project: "harbor" })
const { id } = people[0].samples[0]
await meetings.voices.play({ id, start: false })
const plan = await meetings.voices.remove({ id, preview: true })
```

`list` and `quality` accept the same filters, including `scope: { kind: "meeting", meeting: meetingId }`. Use `sample({ id })` to resolve the verified slice or `play({ id })` to hear it. `move({ id, to: { name, email } })` and `reject({ id, reason })` return a receipt on success. Pass its token to `undo({ token })`. To confirm the removal above, call `remove({ id, planToken: plan.planToken })` on the same group.

## The dictionary

- `fix`: a misheard spelling, replaced at every whole-word match in any letter case (`DTLčko` becomes `DTOčko`, and so
  does `dtlčko`). `--case-sensitive` (config `caseSensitive: true`) keeps the exact-case match.
- `abbr`: an abbreviation. Its substitution must contain the abbreviation itself, so the original stays:
  `MOP` becomes `MOP (Obchodní partner podnikatel)`. A substitution without it is refused.
- `term`: a correct spelling the misheard-term check should know; `--spoken` lists how people say it.
- `keep`: a word the misheard-term check must never flag.

Whole-word matching keeps hyphens inside a token: an entry for `Tavo` does not rewrite part of `Tavo-taa`.
The same boundary protects spoken forms, abbreviation expansion and term meanings. Fuzzy candidates also keep
the whole hyphenated token.

A `term` may list its spoken forms (`--spoken jenezetka --spoken jenezetkou` for JDZ): a whole-word spoken form is
replaced by the term. Other words are compared with the terms and their spoken forms after the Czech ending is
stripped (`jenezetkama` and `jenezetka` share `jenezet`). A level's `fuzzy: { apply, suggest }` (default 0.95 and
0.8) decides what happens: at `apply` or above the word is replaced, from `suggest` up to `apply` `suggest` makes a
term item with the score (rule `dictionary-fuzzy`), below nothing. `--meaning` stores what a term means.

The global Meetings thresholds `global.suggest.terms.fuzzy` supply the initial values. Each dictionary can
override either cutoff independently. A meeting dictionary wins over its project, the project wins over the global
dictionary, and the global dictionary wins over the global Meetings thresholds.

Dictionary entries also merge in order from global to project to meeting. Abbreviations expand at every
mention by default (`every`); `first` expands only the first mention in a transcript, `off` none.

## Config

`~/.genesis-tools/meetings/config.json`. Every key has a default, so the file holds only what you changed. A key
that varies by recorder, source or language sits under that axis:

```jsonc
{
    "version": 4,
    "global": {
        "dictionary": { "abbrExpansion": "every", "entries": [] },
        "language": "cs",
        "capture": { "backend": "native", "activeFps": 1, "retentionDays": 365, "recorders": { "native": { "maxMb": 400 } } },
        "playback": { "listen": { "roundCap": 12 } },
        "suggest": { "questionCap": 12 },
        "assign": {
            "ask": true, "lookbackHours": 48, "maxProposals": 5, "calendarSlackMin": 15,
            "calendarLookbehindHours": 3, "folderWaitDays": 14, "retryFailedMin": 10
        },
        "people": { "sources": { "contacts": true, "calendar": true } }
    },
    "projects": {
        "work": {
            "dictionary": { "entries": [{ "type": "abbr", "value": "MOP", "substitution": "MOP (Obchodní partner podnikatel)" }] },
            "labels": ["Checkout 2.0"],
            "export": { "folder": "/path/to/the/vault/folder" },
            "match": {
                "calendar": { "calendars": ["Work"] },
                "title": { "words": ["Wiki"] },
                "people": [
                    {
                        "name": "Alice Novak",
                        "email": "alice@example.com",
                        "pairedBy": [{ "kind": "calendar", "from": "wisprflow", "entryId": "e1", "title": "Planning", "meetingId": "…", "at": "…" }]
                    }
                ]
            }
        }
    },
    "sources": { "wisprflow": { "autoRecord": { "enabled": false }, "match": { "work": { "folders": ["Work"] } } } },
    "languages": {
        "cs": {
            "ocr": ["cs-CZ", "en-US"], "render": { "unclearLabel": "nejasné" }, "wordCheck": "hunspell",
            "fillers": { "sounds": ["ehm", "hm"], "words": ["jako", "jakože"] }
        }
    }
}
```

`global.assign` timings: `calendarLookbehindHours` (3) is how long before a meeting a calendar entry may start and still
be looked up (never less than `calendarSlackMin`), `folderWaitDays` (14) is how long a meeting waits to be moved into a
source folder before the folder question ends, and `retryFailedMin` (10) is how long after a failed post the project
question is posted again. `languages.<code>.fillers` is what `recorder cut-fillers` cuts for that language: `sounds` are
never words, `words` are fillers that are also real words (cut only with `--all`). `cs` and `sk` ship their lists; `en`
has a shipped list without a block, and a block of another language may omit `fillers` to keep the shipped list of its
code. An older file without these keys reads with the values above.

`languages` has blocks for `cs` and `sk` with every default; another language is a block with every key
(`ocr`, `render.unclearLabel`, `readAloudLabel`, `lineLabel`). `global.language` picks the block that labels the
transcript and reads the screen. `languages.<code>.render.polished` holds the fixed sentences `polish build` writes for a
meeting in that language (`somethingElse`, `someoneElse`, `screenSettled`, `screenHint`, `screenUndecided`,
`confirmed`; `{name}` is filled in). `cs` and `sk` ship them, `en` ships them without a block, and another block may
leave any of them out (the English one). A file without the key reads the shipped phrases, so nothing is migrated.

Older settings are migrated in memory when read; `config show` and other reads do not rewrite the file.
An explicit edit saves the migrated shape under the config lock. For version 1, `global.render` moves to `languages.cs.render`,
`playback.listen.budget` to both `global.suggest.questionCap` and `playback.listen.roundCap`, and
`projects.<p>.match.wisprflow.folders` to `sources.wisprflow.match.<p>.folders`. A version 2 file moves
`projects.<p>.match.calendar.titles` to `projects.<p>.match.title.words`, since the words test the meeting title from
any source. A version 3 file moves `playback.listen.beep` to `playback.listen.tone.enabled` and `beepLeadSec` to
`tone.leadSec`, since the tone gained its sound and belongs to every Moment. A version 4 file moves
`playback.listen.padSec` to both `padBeforeSec` and `padAfterSec`, since a clip may hear more before the asked words
than after them. The code reads only the new places. A file of a newer version still reads (the keys this code knows).

### The tone's sound

`playback.listen.tone.sound` is one of three shapes. A sine `{ hz, sec, volume }` (880 Hz, 0.15 s, 0.6 when unset; the
version 4 shape). A preset `{ preset, volume? }`: `beep`, `soft` and `click` are sines (the Meetings window's Beep, Soft
and Click), and `tink`, `pop`, `ping`, `glass`, `purr`, `bottle`, `morse`, `frog`, `funk`, `hero`, `blow`, `basso`,
`submarine` and `sosumi` are the alert sounds in /System/Library/Sounds; without `volume` a preset plays at its own. A
sound file `{ file, volume }` with an absolute path ffmpeg reads (wav, aiff, mp3, m4a). A file tone is cut to 2 s, and
its length is read once per version of the file. A file that is gone stops the cut with the command that picks another
sound. A Moment's `tone.sound` names what it played: a file answers `hz` 0, its `file` and its length in `sec`. The
service's `tone.presets` lists the presets (each with its volume, a sine's `hz` and `sec`, a file's path, and whether
this Mac has it), and `tone.preview { sound? }` cuts any of the three shapes alone for a Play button.

`languages.<code>.wordCheck` names the word check provider of a language (`hunspell`, `hunspell-cc0`, `macos` or
`off`). Without `--word-check`, suggest and `evidence --raw` check each language's lines with its own provider, and a
language with no provider or an unknown one uses `hunspell`; `--word-check` sets one provider for every language.

A change that would make the file invalid is refused, and the file stays as it was.

`GENESIS_TOOLS_HOME` names the folder above `.genesis-tools`. When it points at the `.genesis-tools` folder itself, so
the records sit in `$GENESIS_TOOLS_HOME/meetings/` instead of `$GENESIS_TOOLS_HOME/.genesis-tools/meetings/`, a
meeting that is not found and an empty `list` say where the records are and what to set.

### Per-call silence and choice order

`play <meeting> --item Q1 --no-tone` suppresses the tone for that Moment without changing the saved setting. The service methods `moment.plan` and `moment.clip` accept `tone: false` for the same purpose, including when an explicit `toneSound` is supplied. Omitting it keeps the saved behavior.

Review-row choices put all scored values highest first, including an earlier answer or the suggested speaker. Their roles and actions stay attached to the same values; unscored choices and actions follow in their existing order. The interactive terminal keeps its existing answer-key order.

## Comments and read receipts

Select words in the transcript to stage a comment. A send records delivery; it remains unread until its receiver acknowledges it. An unread comment can be withdrawn. The comment history shows Unread, Read or Withdrawn.

```sh
tools meetings comments list <meeting> --json
tools meetings comments read <meeting> <comment-id> --json
tools meetings comments withdraw <meeting> <comment-id> --json
```

A receiving agent must acknowledge a comment before acting on it. If withdrawal won the race, acknowledgement fails with `withdrawn-comment`; if acknowledgement won, withdrawal fails with `already-read`. The live `--with-comments` stream emits a `comment-withdrawn` record so a receiver can remove work it has not acknowledged yet. Read receipts and withdrawals remain in the meeting's append-only comment log.

In the REPL, the same operations are `meeting.comments()`, `meeting.readComment(id)` and `meeting.withdrawComment(id)`. They use the same service or in-process implementation as the window and CLI. The CLI also provides `comments stage`, `comments unstage` and `comments send` for scripts and for the window's fallback path.

Routed timestamp links play their Moment in the Meetings window and push it onto its playback stack. `play --moment --window` uses the same path, retaining per-call tone, padding, length and screen options. `playback.window.mode` decides what happens while no window runs: `open` (the default) opens the window on the meeting and plays there, `running` plays in the command player. `playback.window.focus` decides the keyboard: `keep` (the default) brings the window to the front and leaves the keyboard in the app in use, so a ⌘Q or ⌘W typed there never reaches the window; `take` makes Meetings the active app, and the first ⌘Q or ⌘W in the three seconds after it asks for a second press (the window setting "⌘Q quits when pressed": twice after a play link, always twice, or once). Both are rows of the window's settings panel ("Play links") and of Settings → Meetings → Window. With `--json` the command prints the routed request (`{ window: true, route: "running" | "opened", meeting, target, … }`). An explicit `--player`, `--clip` or `--no-start` keeps the command player. A rebuild reopens the window on its meeting without playing the Moment it was started with again.

## Where the data lives

The default root is `~/.genesis-tools/meetings/`; `GENESIS_TOOLS_HOME` selects another GenesisTools data home.
`config.json` holds projects, source matching, the dictionary and playback/capture settings. Each meeting has its
own folder and `meeting.json`; ordinary context files outside it remain references. An explicitly selected
context revision keeps its document text and full commit inside the meeting record. The current API groups the repeat switch
and gap under `global.playback.listen.repeat`. The saved version 7 file retains the boolean `repeat` and numeric
`repeatGapSec` that older stable builds read; the loader groups them for current callers.

A recorded meeting keeps images in `frames/`, their times and displays in `frames.jsonl`, and recognized text in
`ocr.jsonl`. OCR can lag behind capture; a missing OCR row does not mean a missing frame. The decision journal is
`decisions.ndjson`, and listen/answer events are in `questions.ndjson`. Keep these files with the record when making
a backup. Merge and project-change backups are kept under `~/.genesis-tools/backups/meetings/`.

## Speaker evidence and review

Speaker labels are source labels, not person identities. Sure microphone lines offer the recording user and the
explicitly listed people sharing that microphone. The user is capped at 70% for a platform label. Shared microphone
membership stays uncertain until another source identifies the voice. A remote goodbye never closes the recording
user's later lines, and an ambiguous goodbye leaves the departing person unresolved.

Speaking observations expire after at most ten seconds and at the next read. Failed or occluded reads are unknown,
not silence and not a repeated speaker. One assessment ignores an indicator that dominates more than 80% of all
lines with at least twenty samples, or at least 90% of call lines in a long stretch with competing remote speakers.
Raw evidence keeps its observations and reports why the indicator was ignored. A label swap applies only to lines
whose own channel agrees; the review row and transcript selection detail report skipped contradictory lines.

Suggestion collection retains raw and estimated cleaned microphone metrics separately. Linear echo subtraction is
an estimate, so a mixed raw microphone line does not become a remote identity just because its residual is small.
Term candidates come from the meeting dictionary, context, people, user vocabulary and stronger acronym spellings
observed in the same meeting. Vocabulary sources appear on term review rows. No developer-tool glossary is added
implicitly, and a known Czech word form is not rewritten by a phonetic guess.

The Meetings window offers a clean-copy action, shows copy provenance, displays shared microphone groups and lets
you edit their members. Selected transcript lines show the applied rules and ignored indicator metadata. Context
files can be pinned with `context add <meeting> <file> --rev <commit>` or `--before-meeting`. Short listen rounds accept
`listen <meeting> --questions <refs>`; the CLI help describes the question file and item-reference forms.

## Troubleshooting

- If the service is unavailable, use `tools meetings serve --status`. Start it with `tools meetings serve --detach`;
  `--no-idle` keeps it running without an idle timeout.
- If recording fails or gives only the desktop, check `tools meetings record status` and `tools control doctor`
  before changing capture settings. A missing privacy grant is not proof of an empty screen.
- If the screen is slow while a recording runs, run `tools meetings record blockers`: an app with a never-capture
  window (HazeOver) makes every capture stream on its display expensive. Keep
  `capture.recorders.native.neverCapture.action` at `fallback` or set it to `quit`, and check the line in
  `tools meetings record status`.
- If frames have no text yet, use `tools meetings ocr <meeting> --follow`. Use `--retry-failed` for failed reads, or
  `--reread-empty-since 15:56` for empty reads since that local time on the meeting's day.
- Inspect failed command records with `tools genesis-tools logs failures`. The failure's saved context belongs to
  that event; opening Details does not run the failed command again.
- To take back a review decision, use its journal token with `tools meetings journal <meeting>` and the Undo/reopen
  command it names. `revisions` only reports change tokens; it does not restore older transcript content.

### Choosing a short listen round and adding a question

`listen <meeting> --questions Q2,Q7` asks only the named open questions, including any parts split from them. Explicit selection bypasses the minimum priority filter. Unknown or closed IDs refuse the whole selection before a round starts. It also works with `--clip-out` for a read-only export of those stored questions.

`listen <meeting> --questions questions.json` reads a JSON array such as:

```json
[{"from":"1:19:28","to":"1:19:40","about":"text","question":"Who owns the export?","choices":["Alice","Bob"]}]
```

The questions enter the normal decision journal once the interactive adapter and player are ready. Answers, answer subscriptions, split, and Esc use the same path as stored questions. An omitted `decides` saves an answer without changing another finding. Existing equal open questions are reused. `--questions -` accepts one JSON line pasted into the interactive terminal. A piped/noninteractive invocation cannot play an interactive round; add findings with `items add --from-file -` first, then listen by their stored IDs.

Line-scoped terms with a dead or ambiguous anchor are refused. The diagnostic distinguishes a missing time, words in a different line, and words absent from the transcript. `items add --force` deliberately saves an invalid anchor and retains the diagnostic. The decision API and REPL `items.add` accept the same optional `force` flag.

The Meetings window offers Add question or term, clean duplication, question priority, saved document revision, and an indicator tooltip naming a stuck signal and why it was ignored. Its dictionary editor can preview an unsaved entry on pasted transcript lines. The read-only command equivalent is `dictionary test '<lines>' --entry '<dictionary-entry JSON>' --json`.

The transcript's native confidence selector defaults to 70 percent. The service loads the threshold previews together. Changing the selector chooses a loaded preview and saves the threshold in `global.suggest.applyAbove`. CLI `transcript --with-suggested --apply-above 70` uses the same corrections engine for a one-off preview. While a speaker question is open, the CLI keeps the name in brackets. It prints the percentage below the threshold and keeps the numeric confidence in JSON at every level.

A name in brackets is a guess. Its percentage is the rule's score, not a measured probability. The voice match score is a separate cosine. In JSON, `speakerReviewOnly` keeps a guess tentative even when a lower display threshold would otherwise show a name. The same fields are available from the REPL's `lines()` reader. A line with multiple voices stays open for individual attribution until the words can be assigned.

For a meeting-local room person, use `attendance <meeting> --add "Alice Example" --from 0 --to 600 --at-mic`. `--via "Bob Example"` instead names a remote device owner. These finite stays and canonical microphone groups reopen from the meeting record. The native people strip and `meeting.people.edit` use the same implementation. Imported platform speaking and muted names also join automatic question candidates. `Meeting.editPerson` exposes the same operation in the REPL.

## Listening with uncertain evidence

Speaker-question selection and the terminal/native queue rank by `(1 - confidence) × words × distinct answer targets`.
The displayed priority and its minimum filter keep their existing scale. Questions without word counts, including older
records, retain priority order. Matching candidate names alone never multiply reach or establish one voice identity.

Suggested speaker names of a rule (seat, voice, attendance) under the transcript threshold (`global.suggest.applyAbove`,
default 70%) and of an agent remain explicit guesses, as every other kind of suggestion does; a name built on the
user's answer is applied at any confidence. `transcript <meeting> --with-suggested
--apply-above 80` and `rows <meeting> --apply-above 80` change the read's threshold; they do not change saved
confidences. The Meetings transcript has the same local threshold picker and Probe. Confirmed answers remain applied.

`transcript <meeting> --probe-thresholds 50,60,70,80` prints the applied, guessed, open and long-stretch counts at each threshold.
`--spot-check 20` samples distinct lines at 50–69%, asks a short round and keeps its changed/answered result.
`--long-stretch-words 50` prepares longer uncertain stretches, split at canonical call-channel pitch/level or turn
changes. `--prepare-only` saves questions without playback. `--group rules|spot-check|long-stretch|all` selects a group.
The native Items tab has the same preparation controls, group counts, sample result and history. Preparation counts
are adjustable there. `global.suggest.longStretchWords` sets automatic long-stretch preparation.

A speaker answer is matched with the people whom the meeting knows. Accents, name order and parenthetical affiliations do
not affect matching. The full name of somebody new (two to four words, each with a capital letter) names that person.
"Several people" says so on the lines that the clip played, and names nobody there. "I cannot tell" skips the question.
Any other prose, and one word that matches nobody, is kept as a comment and the question remains open. Somebody else
chooses a person; Something else writes a comment. Multiple names in speaking order store ordered voices; sentence boundaries split turns when they
are available. Native Two voices also accepts an explicit word boundary. Ambiguous boundaries retain both names in
an unclear mark. Space pauses/resumes the terminal clip at its current position; entering text pauses playback.
Split clips use saved acoustic word timings when available, otherwise a bounded quiet-gap search, with at least
1.5 seconds before the split. All question clips include the final quoted line through its end.

The source roster keeps self, first-seen times and finite manual windows. A failed, obscured or missing speaking read
is unknown, never an empty-room observation or a repeated speaker. A good read expires at the earlier of the next
read and ten seconds, exclusively. `collect` persists person stays from canonical identified departure events;
later valid speaking observations or confirmed voice assignments veto the inferred leave. Silence requires an
observed quiet call window, with `global.suggest.leaveSilenceMinutes` (10 by default); its confidence remains 50%.
Manual `attendance --add/--remove`, `--from/--to` and the native people strip use the same room-person editor.

`listen <meeting> --enrol-voices` explicitly extracts isolated-call voice embeddings using an already installed
canonical model. Calibrate physical channels and set remote seats first. Enrollment uses solo remote windows or
human-confirmed single-voice lines. A held-out window cannot score itself. Cosine similarity is not a probability;
ambiguous, unavailable or below-gate lines stay unknown with provenance in `voice-embeddings.json`. The original
source audio is never rewritten. The native people controls show enrollment results and canonical voice features.
No model is downloaded by a read or ordinary listening command.

The REPL Meeting handle exposes `editPerson`, `voiceFeatures`, `prepareListen`, and `enrolVoices`, routed through the
same service contracts. `lines({withSuggested:true,applyAbove:0.8})` and `items.rows({applyAbove:0.8})` accept thresholds
as fractions. The CLI threshold uses percentages. Set the project before polishing so its dictionary can apply;
project suggestions use earlier shared attendees/title words, and an unassigned meeting warns when dictionaries exist.
Agent findings may attach an explicit `signature` and `candidates` to speaker ranges and the same `signature` to their
question. The signature groups the questions of one doubt; an answer never names a range that it did not ask about.
Unknown call-channel observations produce unresolved candidate ranges, never an inferred shared voice identity.

The listening budget is an upper bound. On a verified recording, the opt-in modes keep
questions for commitments, genuine conflicts, possible splits and useful repeated passages.
An isolated correction can stay optional in the transcript. The receipt counts deferred
targets separately. An omitted question never confirms an answer.

When a listening question has only one possible name on the selected channel, automatic and
three-pass also offer people who could have spoken on the other channel during the same clip.
A correction across channels applies to this clip alone. It cannot supply a training sample
or suggest names for related passages. A departed participant is still excluded.

### Indicator facts, compact evidence and local speech

`evidence <meeting> --raw --json` always includes `channel: { micShare: number | null }` on each timed transcript line.
The share comes from the calibrated audio channels. A measured zero means only the call was audible.
An unavailable measurement is `null`. `channel.segmentMicShare` reports the time covered by provider
tags separately. `energyMicShare` reports the residual after echo reduction when available.
The CLI measures missing energy for raw or compact evidence in temporary storage. The REPL can use cached
measurements. `items by-channel` skips unavailable readings and cases where echo removal reverses the side.
People found only in speaking or muted observations have `origin: "indicator"`.

A roster mute holds until the next mute list omits that person, the indicator shows them speaking, or
`global.suggest.mutedCarrySec` elapses after the last mute read (600 seconds by default). A mute must cover the
whole transcript line to exclude a call speaker. A participant muted in the call can still speak on the room microphone.

`evidence <meeting> --voice-features` (or `--voices <n>`, which clusters the lines into that many voices) measures
each line's RMS, low-band share, tilt and pitch for both physical audio channels and puts them in a new field,
`voiceFeatures`, on each JSON or raw line. `voice` stays the voice match. Without one of those flags no voice features are
measured. Both flags print only with `--format json`, `--format lines` or `--raw`.

`meeting.labels` reports each platform label's `firstOwnIndicatorSec`, optional `firstJoinSec`, and its earlier-line
count. Ten or more lines before the first own indicator or join produce one `platform-prehistory` label finding at
80 %, with `meaningless: true`. Speaker scoring ignores that label inside the finding's stretch. This rule has its
own id because the existing R20 id already names swapped labels.

`meeting.indicatorGaps` contains `{ fromSec, toSec, reason }` for intervals of at least 60 seconds without a usable
speaking or muted observation while transcript lines are spoken. Empty observations do not establish anyone's absence.
Suggest prints these gaps as warnings. The generic missing-indicator reason does not infer a screen share from silence.

`evidence <meeting> --format lines` prints a name legend and one compact row per timed transcript line:
`index|time|person|micNN%|eENERGY|s[people]|m[people]|text prefix`. Unknown microphone share and energy print `?`.
Text prefixes are bounded to 48 Unicode characters; use raw JSON to read the full transcript. The Meetings Speakers
pane's Evidence facts disclosure uses the same formatter and lists label prehistory, indicator gaps, indicator-only
people and local speech. Its service read is `meeting.speakers` with `evidence: true`; existing readers omit it.

Completed audible calls from the local speech history are matched against transcript words within 15 seconds of the
recording clock. Written files, muted calls and failed calls are excluded. Raw lines carry `localSpeechOutput: true`;
suggest offers `kind: "removal"` at 90 % with reason `local speech output`. Confirmation hides only the matching
line in the corrected transcript; the source transcript stays intact. The speech history is opened read-only.

### Stem term findings and scoped vocabulary

A term finding can supply `heardStem` and `proposedStem` together. For example, `heard: "i na browser"`,
`heardStem: "i na browser"`, `proposedStem: "in-app browser"` replaces the base plus its recognized Czech endings,
keeping each ending. CLI flags are `--heard-stem` and `--proposed-stem`. The finding preview and correction outcomes
list the lines it reaches. Line scope still limits its reach. An unrelated longer word is left alone.

Automatic candidates come from the meeting's resolved dictionary, context documents and people.
The provider's vocabulary spans projects. It contributes a spelling only when the meeting title
or transcript contains it, or a phrase shares a word of at least four characters with the meeting.
Raw evidence still includes the broader vocabulary for inspection. Known Czech words and known inflected stems are
kept, and a run ending in a Czech copula is not glued into a technology name. An observed acronym candidate needs a
stronger spelling in the same meeting and keeps its heard suffix. No missing context is invented to supply a proposal.

`window <meeting> --new-window` forwards an independent-window request to the Meetings face. Each extra window keeps
its own meeting model; `--tab` and `--no-focus` are preserved. Helpers transform themselves into background-only
processes while retaining the signed identity needed for TCC. AppleScript can select the real window process with
`first application process whose bundle identifier is "com.genesiscz.genesistools" and background only is false`.
A desktop check after the parent installs the reconciled app must verify two independent windows and that process selection.

### Seats, project roles and channel attribution

`tools meetings seats <meeting>` previews who sat at the room microphone and who joined the call. The table gives the reason for each person. The recorder is in the room. For other speakers a channel needs at least 60% of five or more decided lines, with raw microphone share above 0.65 for room or below 0.35 for remote. A call roster entry or a calendar invite alone leaves the seat unsure. Two names that one people-book merge joins (`tools meetings people merge`, for example a roster account imported as its email address and the name typed with `--room`) are one person with one seat row: it shows the name typed for the seat, else a name over an address, and a saved seat that holds the person twice shows them once. Last, somebody whom the call showed as speaking with their own microphone on, on two reads or more, sits on the call, when the recording user is known. One voice match on the microphone leaves that person open.

Use `--apply` to save the suggested seats once. Use `--room "River Example"` or `--remote "Lake Example"` to apply a hand choice over the suggestion. Both keep existing seats unless you pass `--replace`, which replaces the entire seating plan, including microphone groups. Unsure people stay unseated. Seats that put you at your microphone alone do not name somebody else there: when the engine hears a second voice of 30 seconds or more that is far from your saved samples, it does not use the seats of the room for that run, says so in its notes, and asks who the voice is. Remote seats use the first join and final leave on the transcript clock. The original roster keeps each separate stay.

`--json` returns the resolved meeting ID, `current` (seats before the command, or null), `suggestion` (seats and each person's name, seat, reason and numeric confidence), `saved`, and `unresolved` with room and remote commands. The window reads the same preview through `meeting.seats.suggest`. In the meeting header, **Seats not set: voice naming is off** opens the editor. **Use suggestion** saves the selected seats.

Store confirmed seating with `tools meetings set <meeting> --seats '<json>'` or `meeting.set({seats})`. The shared shape is `{room: string[], remote: {name, label?, fromSec?, toSec?}[], microphones?: {id, label?, people: string[], deviceId?}[]}`. A microphone group contains only room people or only remote people. ID `self` is the owner's microphone; `deviceId` identifies the device owner. Join is inclusive, leave exclusive. Old remote strings load as named remote seats without changing the source file.

`tools meetings projects people <project> --person <name> --role <role> --alias <names...>` edits explicit project details. The role column and `evidence --raw` show them. Unknown roles stay unknown. Notes never become roles.

`tools meetings items by-channel <meeting> --label <label> --dry-run` plans ranges from channel shares, using saved seats unless `--room` and JSON `--remote` override them. `--mic-max` defaults to 0.2, `--mic-min` to 0.85, `--min-chars` to 25. The REPL equivalent is `meeting.items.byChannel({label,dryRun:true})`. Inspect the plan, then apply explicitly. `replace:{kinds:["speaker-range","question"],by:"agent"}` rejects old suggested agent items in the same journal transaction, only those of the planned `--label`; it applies even when the new plan finds nothing. Shared room voices remain unresolved; `askRoom:{minSec:8,max:6}` makes bounded questions. Each such question decides a speaker-range in the same batch, and that range has no speaker until the question is answered. The shipped `meetings-attribute-by-mic` preset is a worked example. CLI calls without `--dry-run` apply; REPL calls default to a dry run.

A known manual annotation stays separate from channel inference. Supply it through `meeting.items.add({findings:[{kind:"speaker-range",from:60,to:62,label:"Room",speaker:"Alice",confidence:0.7,reason:"Manual annotation: confirmed screen or listening evidence"}]})`, or `items add --from-file`. Keep its actual provenance in `reason`. Do not describe manual ranges as inferred from microphone share.

`tools meetings reject <meeting> --kind speaker-range --where 'confidence<0.6'` selects suggested items with a numeric confidence/priority comparison. It does not evaluate JavaScript. `tools meetings evidence <meeting> --table --from 60 --to 120` and `meeting.evidence({table:true,from:60,to:120})` return bounded per-line evidence. When a line refers to the screen, read `screen --at` before attributing the idea.

`listen --subscribe-answers --follow` keeps following empty rounds until its deadline. Rejected questions emit `questions-rejected` and a subscriber `round-ended` event. Existing `round-end` log events remain supported. Deadline exit 2 prints an explicit timeout diagnostic on stderr.
