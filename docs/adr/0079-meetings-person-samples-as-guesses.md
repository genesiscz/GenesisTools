---
status: Accepted
date: 2026-12-20
---

# A person's hand enrolments and ear-named lines may support voice guesses, behind one setting that is off

After ADR 0076 a person names lines by ear on the listening pages (a line assignment in the meeting's journal), and
the finish keeps that name for the line and its voice group in that one meeting. Nothing of it reaches another
meeting. A sample that a person enrols by hand (`voices add --confirmed`, origin `enrol`) has no confirmed item and no
learning receipt, so both library tiers refuse it (`item-not-confirmed`). A blind replay of eight meetings with 75
such samples of one person in the library gave the same numbers as without them.

Whether the automatic mode may learn from these routes is the owner's decision, and it was open: every single-voice
line a person names by ear, only hand enrolments, or nothing. This decision builds all three behind one setting whose
default keeps the old behaviour exactly, so the owner answers by setting one value.

## Decision

1. **One setting, `meetings.voices.guessFrom`**, in the meetings config beside the voice library's other key. It is
   one key for the whole library, because the guess tier reads the samples of every project, so a key per project
   would not say whose project decides. Three values, each taking what the one before it takes:
   - `answers` (default): only answered questions and confirmations teach, as before the key existed;
   - `enrolments`: also hand enrolments a person saved;
   - `assignments`: also lines a person named by ear, once `voices backfill` made a sample of them.

   `voiceGuessSource(config)` (`src/meetings/lib/engine/learning/guess-sources.ts`) is its one reader, and one table
   maps each value to the origins it admits. A wrong value is refused by the config schema and writes nothing.
2. **Guess tier only.** `proofRefusal` (`RecordingProfiles`) gives a sample of origin `enrol` or `assign` the refusal
   `hand-enrolled` or `ear-named` when the value admits its origin, else `item-not-confirmed` as before. Both new
   refusals are in the set of refusals that may support a guess, so the strict tier never gets a proof for such a
   sample, and a sample of the scored recording is refused before them (`same-recording`), so a meeting never learns
   from its own lines. The validator (`VerifiedLibrary`) checks a sample by its origin through one table, and refuses
   a person's sample outside the guess tier (`guess-only`) even when a proof is supplied. Such a sample can raise or
   produce a guess with a percentage. It never produces an applied name and never teaches the library.
3. **An ear-named line is a sample with a receipt.** With `assignments`, `voices backfill` reads the journal entries of
   kind `assign` whose actor is a person, one target per assignment they gave to one person. The finish's own
   recording stage, run as a preview that writes nothing, says which lines the sampler heard as one whole voice, with
   the side and the span of each; a line it did not hear so gives no sample. The print must have the same side and
   span. The sampler's clean-window key is not compared, because the key binds the preserved source copy of a
   microphone while the print for the line may be cut from the recorder's raw file of the same microphone at the same
   seconds, and that key could never match. The sample has origin `assign`, its learn receipt names the
   assignment (`a<n>`) as its item and the journal entry as its token, and `voices` lists both under the sample.
   The existing receipt, journal and library store hold it; nothing new is stored.
4. **An assignment that no longer stands retires its sample.** The guess tier's validator compares the assignment
   with the record now: an Undo, a new person for the line, or a later assignment over it gives
   `assignment-changed`. The sample stays in the library and is listed, so an Undo of the Undo restores it.
5. **An agent's assignment teaches nothing**, in every value: the actor of the journal entry decides, in the backfill
   and again in the validator. The guard on voice samples (`confirmVoiceSample`) is unchanged.

## Results

All runs on the Mac, in the worktree of this decision (results 1 and 2 at `730fa3a37e`, result 3 at `28dc1577e8`
with only this ADR uncommitted), on scratch clones of homes that hold the
owner's answers; never the real store or library. Blind run: `finish.ts run --arm global` on the eight ledger meetings
with the record's names removed (426 truth lines), then `score`. Rehearsal: `finish.ts run --record as-is` on the
five answered meetings, then `rehearsal`. "Sure" means a guess at 80 % or more; the split was counted on the same
output files with the benchmark's own name folding (`canonicalNames`).

1. **`answers` (default) changes nothing.** Blind run (label `c-blind-answers`): applied names right 50, wrong 10; no
   name 366; guesses right 120, wrong 23; sure guesses right 37, wrong 3; questions 105. Every line has the same name,
   disposition and percentage as the baseline `blind-fold3`. Rehearsal (label `c-answers`): lines without a name 121,
   guess 2242, confirmed 1243, open questions 121, truth 355 right and 4 wrong of 367, changed person-confirmed lines
   0; line by line the same as `fold5-mine`.
2. **`enrolments`** (label `c-blind-enrolments`, the same home plus the 75 hand-enrolled samples of one person): no
   line changed its name or disposition, and 821 percentages changed. Applied names, guesses right and wrong, lines
   without a name and questions are the same as in 1. Sure guesses right rose from 37 to 57 and sure guesses wrong from
   3 to 10. All 7 new sure wrong guesses are on one meeting (2026-11-24), whose truth is in doubt (ADR 0076).
3. **`assignments`** (a clone of a later home that holds 138 standing assignments a person made by ear, over 129
   lines, and 2 hand enrolments). `voices backfill` on the five answered meetings made 2 samples: the sampler heard
   only 2 of the 129 lines as one whole voice (over all five meetings it gave a clean window to 52 of 5389 lines it heard). The same
   clone with `answers` (label `c-blind-p11-answers`) gave exactly the numbers of `blind-fold3`, with no percentage
   changed. With `enrolments` (`c-blind-p11-enrolments`, the 2 enrolments only) 811 percentages changed, sure
   guesses right 41, wrong 3. With `assignments` (`c-blind-p11-assignments`, the 2 enrolments and the 2 ear-named
   samples) applied names, guesses right and wrong, lines without a name and questions are again the same as in 1;
   sure guesses right 48, wrong 3. The two ear-named samples alone changed 593 percentages and added 7 sure right
   guesses and no sure wrong one. Each was refused for its own meeting (`same-recording`).

## Rejected

- **Return a guess-only refusal early for an enrolment** (a first trial patch made `proofRefusal` answer `later` for
  every `enrol` sample, and the validator accept it in every tier). The tier logic must decide: the patch let an
  enrolment through the strict validator whenever a proof reached it, and it could not tell a value that admits
  enrolments from one that does not.
- **A key per project, like the engine mode.** The guess tier reads samples of every project, so the source sample's
  project and the scored meeting's project could disagree about one sample.
- **A new store for ear-named samples.** The learn receipt already names a journal entry and an item; an assignment id
  fits the item, and the library already lists and corrects every sample.
- **Learn an ear-named line without the sampler.** An answer says who speaks a line, not that its audio is one clean
  voice (ADR 0076, Rejected). A line the finish's sampler did not hear as one whole voice gives no sample.
- **Compare the sampler's clean-window key with the print's, as answered samples do.** On the measured meetings the
  key and the print came from two files of one microphone (the preserved source copy and the recorder's raw file), so
  not one line matched, even where the sampler heard one clean voice. The side and the span say the same thing about
  the same seconds.
- **Remove a retired sample from the library on Undo.** The Undo of an assignment changes no item, and the transition
  of answered samples is item-based. The validator's check of the live assignment retires it, and an Undo of the Undo
  restores it without a library write.
- **Default to `enrolments`.** It raised sure wrong guesses from 3 to 10 on the blind run, all on one meeting whose
  truth is in doubt; the owner decides whether that trade is worth 20 more sure right guesses.

## Consequences

- The owner turns a value on with `tools meetings config set meetings.voices.guessFrom <value>`; `answers` turns
  everything off again. With `assignments`, `tools meetings voices backfill <meetings…>` must run once to make the
  samples, and it runs the finish's recording stage for each meeting (minutes per meeting).
- A library that holds an `assign` sample does not parse in a build older than this decision, because the sample's
  origin is a closed list there. The default value never writes one.
- The live voice job (after each decision) does not make ear-named samples; only an explicit backfill does.
- The value `assignments` is worth only as much as the sampler admits: today about 1 % of heard lines get a clean
  window, so most lines named by ear give no sample.
