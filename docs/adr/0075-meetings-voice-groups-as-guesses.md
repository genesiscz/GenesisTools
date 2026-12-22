---
status: Accepted
date: 2026-12-19
---

# The automatic mode names whole voice groups as guesses, from a second library tier

After the switch to the global grouping (ADR 0074), a whole automatic finish still named no line by voice. On six own
meetings and 297 truth lines it named 14 lines right and 10 wrong, left 273 without a name (9 right and 3 wrong
guesses), and asked 74 questions. The verified voice library offered no sample to any of them. Of its 189 samples, 184
come from a confirmed item that has no clean-window key, because the key exists only since 2026-12-17, and 5 have no
record or item. No sample was refused only for its date or its project.

## Decision

1. **Two library tiers.** The strict tier stays as it is: it alone gives applied names and it alone teaches the
   library (`learn: "verified"`). A second tier supports guesses only. It takes a human-confirmed single-speaker sample
   that the strict tier refuses only for its date (confirmed after the scored meeting), its project, or a confirmed
   item without a clean-window key. A sample of the scored recording (same meeting, same root meeting, same audio
   digest) never counts, and the strict validator (receipt, human authority, journal, model) still runs on every
   sample of the second tier. `RecordingProfiles.read` returns the tier as `guess`.
2. **The group's voice comes from the grouping.** The `global` grouping returns, with its turns, one pooled CAM++
   vector and the seconds of clean speech of each final voice. Group naming compares that vector with the prints only
   when its model id is the library's (`campplus:<sha256 of the model file>`); the two ids are the same model.
3. **One score scale.** Both passes of the group naming (prints of the same track, then prints of every seat)
   standardise against the fixed prior. The every-seat pass decides, as a guess, a group that the same-track pass
   does not name.
4. **A second layer.** `automatic` binds the identity `group-voice`. A line that its own voice names keeps that name.
   A line without one gets its group's person as a guess (review only), with the band (`sure` or `check`) and the
   group in the item evidence. A group guess never replaces a name: not a line's source label that names a
   participant and that no other range or label item doubts, not another labeler's person that is not itself a
   guess, not an answer. A group guess writes no learning receipt.
5. **One question per group, where the review asks whole questions.** `groupSpeakerQuestions` makes all guesses of
   one voice group (and one roster key) one question that decides all their lines, with the guess as the first
   choice. The material review that `automatic` binds (`repeated-labels`) still splits every speaker question into
   one question per played clip (`ReviewPassages`: an answer decides only the clip it played), so in `automatic` a
   group gets clip questions as before. Whether a group answer may decide unplayed lines is left to the owner.

## Results

All finish numbers come from `scripts/benchmarks/meetings/diar/finish.ts`: `run --arm global --jobs 2` on a frozen
worktree, with a scratch store of APFS clones and a cold voice library, then `score`. They ran on the Mac. The
before arm ran at `e60014180f`, the final arm at `c0b1b74e63`.

1. The truth ledger of 309 lines (297 in these six meetings), the gate. Before: right 14, wrong 10, no name 273,
   guesses right 9 and wrong 3, questions 74. After: right 14, wrong 10, no name 273, guesses right 60 and wrong 19
   (76 % right), questions 74. Per meeting (right, wrong, guesses right/wrong, questions), before then after:
   - 2026-11-10: 5, 4, 0/0, 12; the same.
   - 2026-11-11: 2, 0, 4/2, 10; the same.
   - 2026-11-12: 3, 4, 0/0, 15; 3, 4, 14/1, 15.
   - 2026-11-18: 2, 0, 2/0, 9; 2, 0, 3/1, 11.
   - 2026-11-23: 2, 2, 2/1, 13; 2, 2, 18/8, 11.
   - 2026-11-24: 0, 0, 1/0, 15; 0, 0, 21/7, 15.
2. The ledger of 456 lines (426 in eight meetings; the before arm ran 2026-11-19 and 2026-12-04 separately). Before:
   right 43, wrong 10, guesses right 9 and wrong 7, questions 109. After: right 43, wrong 10, guesses right 92 and
   wrong 23, questions 109.
3. AMI test split, `global`: DER 23.31 % (missed 11.20, false alarm 4.15, confusion 7.96), speaker count exact on
   12 of 16, the same as before. Command: `run.ts diarize --corpus ami-sdm --split test --diarizer global --label
   global-p8 --jobs 3`, then `run.ts score --corpus ami-sdm --split test --hypothesis global-p8`, at `f64f7653af`
   (the grouping code is the same at `c0b1b74e63`).
4. Own room lines, the engine row of `naming.ts score --corpus own --groups global --library cold --detail` on the
   current ledger (226 lines): applied right 15.9 %, applied wrong 1.3 %, guess right 47.8 %, guess wrong 23.9 %,
   unknown 11.1 %. Each line alone on the same lines: right 17.1 %, wrong 1.2 %, unknown 81.7 %. `GroupNaming.ts`
   did not change, so the AMI naming rows do not change.

## Rejected

- **The second tier as first written** (only samples refused for their date or project). It takes 0 samples on these
  meetings, so it changes nothing. The tier also waives a missing clean-window key, because that key is missing only
  because the item is older than the key.
- **A group name over a line's own name** (the group naming of P7, where the group's name replaced each line's). On
  the replay before the guard (`p8-d4`), the group guess replaced 4 source names that were right, 3 of them with the
  same person, and the right count fell from 14 to 10.
- **A guard on every source name** (`p8-d5`: no group guess on any line whose source label names a participant). It
  kept the 14 right names, but the guesses fell from 85 to 23, because on one meeting every source label names a
  participant while other suggested ranges doubt most of those lines. The guard now holds only for a line that no
  other range or label item covers.

## Consequences

- A meeting whose attendees have no seat at labelling time (2026-11-10, 11-11 and 11-19 in the blind replay) gets no
  voice naming at all. That rule is older than this decision.
- Most samples of the second tier still fail the strict validator for a missing receipt (21 to 81 per meeting), so the
  tier holds 3 to 42 samples per meeting.
  Since 2026-12-22 ([0089](0089-meetings-doubtful-and-older-samples.md)) a migrated or moved sample needs no learn receipt
  in this tier.
- A group question spans the first to the last line of the group, so `listen` plays its passages across the meeting.
  In `automatic` the material review splits it into clip questions, so the questions per meeting did not fall (74
  before and after on the gate ledger, and every question decided one item).
- No sample is saved by any of this. Learning still reads only the strict tier.
- Since 2026-12-22 a clear guess holds its person's place. When one attendee has no sample and one large group is left,
  the group is that attendee's guess, at 0.9 times the weakest guess it rests on. Before, only an applied name held a
  place, and no group of these meetings reaches one from samples alone. With every sample of one person hidden in turn
  (five meetings, `hide-one.ts`), 7 large groups get the last person's name and all 7 are right. Before, 3 did.
