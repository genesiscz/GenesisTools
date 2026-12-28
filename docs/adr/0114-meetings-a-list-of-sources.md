---
status: Accepted
date: 2026-12-22 18:33
---

# A meeting reads its facts from a list of sources, and one source owns its lines

A meeting read everything from one source: the first block of `record.sources`. In practice that was Wispr Flow. Our own
recorder kept the microphone and the call beside it on most meetings, and no rule about speakers could use them. A
meeting that only our recorder recorded had no evidence at all. A second call app, or a second recorder, would have
met the same wall.

## Decision

1. **A meeting has a list of sources** (`sourceRefsOf`, `linkedSources`). A source says which facts it can give:
   words, channels, speaking marks, participants, sound, a live recording.
2. **One source owns the lines.** It is the first block with a `meetingId`, as before. Answers, guesses and questions are
   saved by line, so a second source never adds, moves or replaces one. The owner never changes by itself. A provider
   that is linked later to a meeting with our own words is a second source: it changes neither the start of the
   meeting nor the saved copy of the lines.
3. **Our own recording is a source with the id `recorder`.** Its files in the meeting folder prove it, so the record gets
   no new field, and an older build reads every record. It has a block only when its own words are the lines.
4. **The list is read in one place**, `OpenedMeeting.sourceEvidence()`. It asks every source, moves each answer to the
   clock of the lines, and gives the rules one piece of evidence, as before.
5. **Facts are combined by gap, never by sum** (`combinedEvidence`). The preferred source answers where it listened. The next
   one fills what is left. A failed read is a gap, because "nobody speaks" and "nothing was read" are two facts. Ten
   minutes without a new mark are a gap too, for a source that saves only changes (`longSilences`). The order is a
   setting per fact (`global.sources.prefer`).
6. **One source gives back the same object.** A meeting with one source keeps its evidence byte for byte.
7. **A second source that fails never breaks a meeting.** It is logged and left out, and `evidenceParts()` names the reason.

A worked example with invented people. Wispr Flow owns the lines of a call. From minute 10 to minute 12 another window
covered the call, so its reads failed. Our recorder read the window by another way and saw Bob speak. The lines of
these two minutes now count Bob. Everywhere else the readings of our recorder are not used, although they exist.

## Our own words as the lines

Added with `tools meetings transcribe`, which writes a recording down that no other source has.

- **The owner stays also for our own words** (point 2). So the job after a recording does not take the lines early: it
  waits 30 minutes for another source, and longer while a source has a meeting of the same time that is not linked.
- **A source that comes later changes no answer.** The answers stand on our lines, and our lines stay. The later source
  is a second source: it fills gaps of the evidence. To give it the lines would leave each answer without its line, so
  that needs a command of its own that moves the answers. It is not built.
- **New words never replace lines with an answer, a name or a comment on them.** Open guesses on the old lines go away with
  them, and the engine makes new ones.
- **The two tracks are saved once more as one file** (`audio/two-channels-*.ogg`, microphone left, call right). The voice
  comparison, the echo measurement and the samples read one file with two channels. The other way was a second
  reader in each of them. The file costs about 0.6 MB per minute and goes away with the tracks.
- **The setting has no default in the saved shape.** A new default would change the config that a waiting review is keyed
  by, and start each of them again.

## Who reads the owner, and who reads the list

- **The owner of the lines:** every reader of the transcript, its labels, its word list, its calendar and its folders; the
  join and the merge (they move lines); the copy of the provider's sound; the name of a start alert.
- **The list:** the evidence of the rules, the finish (from this Mac only), and the revision that tells the window to read
  again.

## What a person sees

- **One report for every door** (`describeSources`): the command, the service, the REPL and the window show the same texts.
  A text comes from the source's own label and facts and from the reason that it saved, never from a check of its name.
- **The report is stricter than the combination.** A source that saves only changes states no coverage, and the
  combination takes that as the whole meeting (see Rejected, the last point). In the report ten minutes without a new
  mark count as not read, because one recording had 161 readings in three hours and would have said "read for all".
- **The channel order of our own file is a fact** (`writtenLayout`). The check by tagged passages needs 20 on a side,
  so a short recording had no microphone although our own code wrote it to the left channel.

## Autostart

- **Each source has its own switch, and the watcher asks every source that is on.** The first one that sees a meeting
  starts the recording. The others that see it are kept with it (`also` in `watch-auto.json`), so one call gives one
  recording, and it ends when no source sees it. Only a provider can tell two calls in one app apart, so a provider that
  is at another meeting ends the recording.
- **A provider that comes later is linked to the running recording**, and tried again at each look until that works.
- **A muted call is a call.** Our own detection starts from the microphone, and an app may give it back while the user is
  muted. So a call ended when no known app uses the microphone and its window is gone, both for two looks. A window that
  nobody read is unknown, and then the microphone decides alone after 60 s. The rule is in `own-recording/live-call.ts`.
- **A failed read is no end.** A read that failed counts as the last read that answered. When none ever answered, the
  window is unknown: without the Accessibility grant such a row comes every minute, and the recording would never stop.
- **Our own source has nothing to refresh.** Its files are the recording (`inRecordFolder`), so an ended call leaves no
  state. The next call of the same app process can have the same id, and it must start again.

## Results, 2026-12-23 01:55: how good is our own recording alone?

`scripts/benchmarks/meetings/own/compare.ts`, on the Mac, with the code of 7d5caf839b (the joined meeting with the repair of
8b12402c2e), on a copy of the owner's store: 15 meetings with 178 lines that a person judged by ear. The same lines, engine
and voice library in each arm. Right and wrong include guesses.

| The engine knows | hears | right | wrong | no name | questions | voices of 30 s without a name |
| --- | --- | --- | --- | --- | --- | --- |
| the other app alone | its sound | 153 | 18 | 7 | 23 | 13 of 52 |
| our channels, no call window | our tracks | 135 | 6 | 37 | 30 | 13 of 51 |
| our channels, and the marks as if our reader had saved them | our tracks | 143 | 6 | 29 | 25 | 10 of 51 |
| both, today's order | its sound | 153 | 18 | 7 | 23 | 13 of 52 |
| both, our channels first | its sound | 149 | 17 | 12 | 28 | 14 of 50 |

- **Our recording alone names 10 lines fewer, and 12 fewer are wrong.** On the 169 lines that our tracks have sound of, it is 142
  right and 6 wrong, against 144 and 18.
- **The marks of the call window bring 8 lines**, all from no name to the right one, in three meetings.
- **Of the 14 lines that only the other app gets right, 8 have no sound in our tracks.** Five are in a recording that was paused after
  15 minutes and never resumed. Two are in the gap between two recordings of one meeting, and one is before our recorder
  started, 64 seconds into the call. In three more the only voice at the microphone is the owner, whom no seat names.
- **The order of the sources stays.** Our channels first give 4 right lines fewer and 1 wrong line fewer. Three of the four are in the
  joined meeting: with our channels its short first part has too few stretches to prove which channel is the microphone.
- **Our channels change nothing while the other app gives its own.** None of 10,762 lines shows another name.

What it does not say. The words of every arm are the other app's, because the truth is saved by line, so our own words are not
judged. The marks are the other app's too, so the arm says what our reader is worth when it sees the window, not whether it
does. For the same reason nothing here compares the two orders for the marks. Three meetings hold 134 of the 178 lines. The
voice library was taught by the other app's sound. The clocks of our tracks were corrected first (0120).

**Our own recording does not know its people.** When its words become the lines, nobody writes into the record who owns the Mac
and whom the call window showed. Another source gives both. With them, the third arm has 146 right and 7 wrong, 23 questions and
8 voices without a name. The new wrong line is a guess of 50 % on a short line at a microphone that two people share. It is
not in the code, because it adds a wrong line.

## Rejected

- **A list in each rule.** About 30 places read the segments and the speaking marks. Each one would need the order, the
  clock and the gaps.
- **A union of the readings.** Two sources read the same window, and the rules count readings. One observation would
  count twice.
- **A block for our recording in every record.** The files say it already, and a block with a `meetingId` would compete for
  the lines.
- **Fill the time after a reading expired.** A reading counts for at most ten seconds, so Wispr Flow has such holes. It
  states no coverage, and that means the whole meeting. A change here needs a measurement first.

### The sound says the language of our own words (2026-12-26 05:12)

Our own words were always written in `global.language`, and its default is `cs`. The model does not refuse another
language: after a few lines of English it wrote invented Czech.

- **A language that a setting names always wins**: `sources.recorder.words.language`, else `global.language` when the
  settings file holds it. Only the shipped default gives way to the sound. A saved shape did not change.
- **A local Whisper model hears the language**: the model that writes the words, or, with a provider on a server, the
  local default model. A Mac without that model hears none, and the usual language is written. It hears up to six
  stretches of 5 seconds or more on each side, spread over the recording. One stretch is no proof. Of 126 clips of
  eight real Czech and Slovak recordings, nine sounded English, one of them clearly. So two stretches and one of every
  five must show a language with 80 %. One is enough only when there are fewer than three.
- **Each side has its own language, and a side can mix several.** Then it is cut where the language changes. Cuts
  between clips of 28 seconds were not enough: a clip with two languages lost what was said in one of them.
- **Slovak is not Czech.** On a recording with a Slovak voice at the shared microphone, the lines of that voice agreed
  with another source in 55 % of the words, and in 45 % when all was written as Czech. The cost: the owner's short Czech
  answers between the Slovak ones fell from 61 % to 56 %, because a stretch under 5 seconds takes the language of the
  nearest long one.
- **Rejected: `auto` as the default.** The model then decides each clip alone, and the nine clips above would be English.

## Consequences

- Our recording as the second source is read only when its files exist: a check for two files per meeting.
- The saved copy of a second provider is in `source-copy/recordings/<id>/`, beside the copy of the lines.
- A meeting with lines from its own recording can be the target of a merge, not the meeting that goes away.
- The new settings change the revision of a review that waits for an answer, as every new setting does. Such a review
  starts again.
- `scripts/benchmarks/meetings/evidence-parity.ts` proves point 6 on a clone of a store.
