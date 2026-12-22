---
status: Accepted
date: 2026-12-20
---

# A line heard as several voices is cut at its voice turns, as a guess

After ADR 0076 a transcript line that two people speak was still one line with one name. On one meeting with two
people in one room at one microphone, an agent wrote 54 one-line proposals (`rules: ["agent"]`, confidence 0.5,
"both speak on this line") and for each a question that asks who speaks and where the voices change. They stayed open
after every automatic finish: 54 of the 121 open questions of the five answered meetings. The grouping of the whole
recording (`global`, ADR 0074) already knew the voice turns inside these lines, and the answers of ADR 0076 already
named most voice groups, but the voice pass dropped every line the grouping heard as more than one voice.

## Decision

1. **The grouping hands over the turns of a line it hears as several voices.** `RecordingObservations.turnsIn` gives
   the turns of the grouping inside a line in transcript seconds, cut to the line, under the group ids of the single
   lines. `RecordingInputs.voiceGroups()` returns them for every verified line of kind `multiple` or `overlap`.
2. **A line is cut when every turn of 0.6 s or more has a named group** (`segmentLine`,
   `src/meetings/lib/voice-turns.ts`). The names are the group names of the same pass (prints or answers, ADR 0075 and
   0076); a name by elimination does not count. A shorter turn is noise of the grouping (the other voice's last
   syllable at a whole-second line start, a breath). The turns of one person in a row are one segment. A person who
   speaks again after another (one voice, a moment of a second, the first again) leaves the line uncut
   (`voice-returns`). A piece of fewer than two words joins the piece before it. The line is cut only when two or more
   people remain, and only when each of them may speak the line (line eligibility). Otherwise it is left as it was and
   its question stays open. The bound comes from the data. Of the 2,741 turns inside the lines of 2026-12-04 heard as
   several voices, 372 last under 0.2 s and 137 from 0.2 s to 0.3 s, a peak of edge noise; 447 more last from 0.3 s to
   0.6 s. The five meetings speak 0.29 to 0.37 s a word on their faster lines (the lower quartile of the time to the
   next line over the words, on lines of five words or more), so a turn under 0.6 s holds at most one word, and its
   piece would join its neighbour anyway. With the time-only cut of the first version, a bound of 0.3 s cut 38 more
   lines on 2026-12-04 and 9 more on 2026-11-23, and a bound of 1 s cut 35 and 11 fewer. Those 47 extra lines are not
   judged.
3. **The word index of a cut.** When every word of the line has a word time, a segment starts at the first word whose
   middle comes at or after its turn's start. Without word times (no meeting of the rehearsal has them), the line's
   speech runs from its first turn's start to its last turn's end, each word takes a share of that time by its letters,
   and a segment starts at the first word whose middle share reaches its turn's share. Such a cut keeps 80 % of each
   name's confidence. **Then the cut moves to a sentence start.** When at least half of the cut lines hold a sentence
   end (`.`, `?`, `!`, `…`), the transcript marks its sentences (`marksSentences`), and each cut moves to the nearest
   word after a sentence end, at most four words away (the earlier one on a tie). A cut with no sentence end that near
   leaves the line uncut (`no-sentence-end`): the voices of two people change inside a sentence only when the grouping
   heard a change that is not there. A transcript without the marks keeps the time-placed cut.
4. **Only a line an open question asks about is cut.** The voice pass cuts a line only when every stated name of the
   line (an agent's or a person's one-line range, `statedNames`) is decided by an open question, and the cut hears
   every voice of each of those names (a name joined with ` + ` is heard voice by voice). On any other line the
   grouping's second voice is no guess, and the line keeps its whole-line guess (`voiceTurnAsks`,
   `src/meetings/lib/voice-turn-retirement.ts`). A question and its ranges that the cut retired (decision 6) still
   count as asked, so the cut stays on the next finish. Alone, the grouping's second voice was wrong as often as right:
   see "Cut every line the grouping hears as several voices" below.
5. **The cut is a guess.** The voice pass gives the line one label with `turns` (each segment's person, first word and
   confidence); the proposal is a `speaker-range` with `voices`, `segments` (the saved shape, unchanged),
   `evidence.reviewOnly` and `evidence.voiceTurns` (`placement` and each segment's score). The line's confidence is its
   least sure segment. The transcript shows each piece as `[Name: NN %]`; nothing is applied, learnt or asked. It never
   replaces a name another labeler gives the line, a confirmed range, an assignment, or a source label that names a
   participant with nothing else on the line. The proposal step checks decision 4 again.
6. **The cut settles the agent's "several voices" question** (`retireByVoiceTurns`,
   `src/meetings/lib/voice-turn-retirement.ts`). An open question about a speaker is settled when an item it decides is
   an agent's one-line range on the cut line whose every voice the cut hears (or that names nobody), and every other
   item it decides is already rejected. The question and those ranges become rejected with
   `evidence.retired: "the voice turns of its line name every voice of the line"`. A range no open question asks about
   is never touched. When a later finish no longer cuts the line, or the cut no longer hears the agent's person, both
   come back as they were.

## Results

Measured on the Mac in the branch's worktree, on commit 07096c9 against the base e8f07ea809. The rehearsal replays the
five answered meetings (`scripts/benchmarks/meetings/diar/finish.ts run --record as-is`, then `finish.ts rehearsal`);
the blind run replays eight meetings with fresh records (`finish.ts run`, then `finish.ts score`).

- Open questions after the finish: 121 on the base, 98 now. All 23 fewer are on 2026-12-04 (56 to 33), where the
  "several voices" questions went from 54 to 31: each of the 23 cut lines settled its question and the agent's range.
  The other four meetings keep every question.
- Lines with segments: 26, 23 on 2026-12-04 and 3 on 2026-11-12. Of the 52 asked lines of 2026-12-04 that the
  grouping heard as several voices, 23 were cut; 11 have a turn in a group with no name, 8 a voice that comes back, 7
  only one voice after the short turns, and 3 no sentence end near the change.
- Truth: 355 right and 4 wrong of 367 lines, as on the base. Changed person-confirmed lines: 0.
- Blind: 50 applied right and 10 wrong, 120 guesses right and 23 wrong, 105 questions, the same as on the base. A fresh
  record holds no agent's question, so no line is cut there: the blind run shows that nothing else changed, not how
  good the cuts are.
- 15 cuts judged by reading: 7 right, 1 wrong, 7 that cannot be told. 11 of them were read for the first time (6
  right, 1 wrong, 4 cannot be told); one cut of 2026-12-04 and the 3 cuts of 2026-11-12 were read while the rules
  were tuned. The text of 2026-11-12 cannot tell its speakers apart; 2 of its 3 cuts sit where the voice plausibly
  changes.

## Rejected

- **Ask a question for each cut.** The owner wants fewer questions; a guess with its percentage is enough. A cut is
  never a question (`groupSpeakerQuestions` skips `evidence.voiceTurns`).
- **Settle every agent range the cut agrees with.** The first version did. On the meeting of 2026-12-04 it retired 33
  agent ranges for 16 questions: 17 of them asked nothing, and on 4 lines an applied agent name at 90 % became a guess.
  Only a range an open question decides is settled now.
- **Recognise the question by its words.** The agent wrote the question in the meeting's language, in its own words;
  the stored shape has no mark for "several voices". The rule reads the items instead: an agent's one-line range, a
  question deciding it, a cut that hears the agent's person.
- **Cut by time alone.** The first version placed each cut by the share of the turns' time and stopped there. Of the 16
  cuts on 2026-12-04 that settled a question, judged by reading (the words, the lines before and after, and the Czech
  verb endings that tell a speaker's gender), 7 were right, 7 wrong and 2 could not be told. Every real voice change
  sat right after a sentence end. The misplaced cuts were 1 to 3 words off it, early and late alike, so a shift of the
  time model could not fix them, and the sentence end could. Moving each cut to the nearest sentence start within four
  words made 10 of the 16 right (3 of the wrong ones among them) and left the 2 that cannot be told. The 3 wrong cuts
  with no sentence end that near get no cut, and one right voice change before a one-word answer now joins that word to
  its neighbour, so the line keeps its question.
- **Cut a line where a voice comes back.** Of 36 cuts judged by reading (the 16 above and 20 more on 2026-12-04,
  2026-11-12 and 2026-11-19), 7 had one voice, a moment of another and the first voice again. The 6 of them that could
  be told were all one person's speech; the middle voice lasted 0.7 s to 1.8 s where the turns were dumped. Every right
  cut was one change between two voices. The length of the shortest voice did not tell right from wrong: right cuts had
  shortest voices from 0.6 s to 7.8 s, and the 4 wrong cuts with one change from 0.7 s to 1.6 s.
- **Cut every line the grouping hears as several voices.** The version before decision 4 did. On 2026-12-04 it cut 45
  lines; the 15 cuts on lines no question asked about, judged by reading, were 4 right, 6 wrong and 5 that cannot be
  told, while the 12 cuts that settled a question were 10 right, 0 wrong and 2 that cannot be told. The blind run
  counted 26 wrong guesses against 23 on the base commit, all 3 more on 2026-11-24, where one cut line is wrong and two
  name a second voice that the ledger does not have. A cut also replaced the line's whole-line guess, so every wrong
  cut hid a guess that may have been right.
- **Place the cut by the line's start and end.** A line ends at the next line's start, often after a pause, so the
  share of the line's time puts the cut late. The turns' own span is the speech of the line.
- **Keep each segment's confidence in `segments`.** That changes a saved shape. The scores are in `evidence.voiceTurns`
  beside the segments.

## Consequences

- The ten questions of 2026-11-23 that the work item counted with the 54 are not about several voices: each asks who
  says one line, with an agent's name from other meetings. A cut settles one of them only when the line is heard as
  several voices and the cut hears the agent's person.
- A line heard as several voices whose turns lie in a group with no name stays one line with its question.
- The voice pass now reads the transcript text of the lines it cuts.
- A cut names its line with its voices joined (`Name + Name`). The candidate people of a line (`LineSpeakers`) split
  such a name into its voices, so a joined name never becomes a person of its own in the scores of other lines.
- The reconciler drops an automatic one-line range that contradicts a stated name of its line (`ProposalReconciler`).
  A cut agrees with a stated name when it hears each voice of that name, the same rule as decision 4. The name match
  (`sameName`) took a joined name for a full name it contains, but never for a one-word name: on 2026-12-04, where the
  agent wrote one of the two people by a first name only, 9 of the 23 cuts on asked lines were dropped there.
