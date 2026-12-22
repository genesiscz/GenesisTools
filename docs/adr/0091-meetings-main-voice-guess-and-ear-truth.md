---
status: Accepted
date: 2026-12-22 00:10
---

# A line takes a guess from its main voice, ear truth is the gate, and a contradicted line teaches no voice

A line gets the name of its voice group only when the grouping hears one voice in it. On eight meetings, 31 of 141
lines that a person had named by ear showed no name in a blind replay, and most of them had one voice for almost the
whole line and a second one for a moment.

The benchmark could not judge such a change. Its ledger mixed two truths. A line named by ear was heard by a person. A
line of the record was named by an answer, and one answer can name a whole voice: in the ledger of 2026-12-21, 114
answers name 416 lines. Against the person whom the ear-named lines give the voice group, ear truth agrees on 125 of
129 lines and record truth on 83 of 124. Good changes were refused for lines that were wrong in the truth.

## Decision

1. **`Hearing.main` is the group that speaks most of a line**, with its part of the speech and its seconds
   (`engine/identity/MainVoice.ts`). Speech that several voices share is split evenly between them. It stands beside
   `Hearing.group`, which stays absent on a line of several voices, so samples, the support of an applied name and the
   echo rules read what they read before.
2. **A line whose main voice holds 60 % of its speech and 0.6 s takes the name of that group as a guess.** The line is
   a guest of the group: it is no member, gives no vector and no anchor, and no attendee is found through it. A line
   that a person decided, or that already has a certain name, is not touched.
3. **The share lowers the confidence** by the factor `(1 + share) / 2`. So the guess never shows more certainty than
   the group's own name. (Replaced on 2026-12-22 by [0121](0121-meetings-a-percentage-counts-the-line.md): the factor
   lowered too little, and the seconds count too.)
4. **The guess asks nothing.** `evidence.mainVoice` holds the share, and the group question leaves such a line out,
   as the cuts of [0078](0078-meetings-voice-turns-cut-a-line.md) are left out. When the group's question is answered,
   the next finish renames the guess with the group. An answer about the voice therefore never confirms a line where a
   second person speaks.
5. **Every scorer reports three parts of the truth and never their sum**: `ear` (a line of a listening page),
   `record` (a decision of the record) and `one-line` (a record line whose answer named that line alone). A record row
   of the ledger keeps the identity of its answer and how many lines the answer named. `finish.ts score --gate` and
   the ear column of `windows.ts` decide; record truth stands beside them.
6. **A line teaches a voice only when nothing gives that voice to somebody else.** Each speaker range keeps the voice
   that speaks most of its line and the person whom the ear-named lines give that voice (`evidence.heardVoice`). A
   sample is refused when that person is another one. Without ear-named lines, the majority of the answers about the
   voice decides. One answer is one vote, however many lines it named, and a tie refuses nothing. The rule runs when a
   sample is made (live and in a backfill) and again when another meeting reads the sample (`contradicted`), because
   the contradiction often comes later.
7. **`dominant-stretch` stays off** ([0077](0077-meetings-sampler-offers-the-window.md), note of 2026-12-22). It
   teaches nothing until the sample is cut from the offered stretch, and in a meeting without ear-named lines the guard
   of decision 6 still lets wrong samples through.
8. **Two ear answers that name different people for one line are a conflict**, also when both come from one kind of
   source. Such a line is neither right nor wrong. A score prints how many there are, and what ear truth would read if
   the first answer counted, so that leaving them out never looks like a gain of the engine.

## Results

All runs on the Mac, in the worktree of this change, with the ledger of 2026-12-22 (587 lines, 3 conflicts).

1. **The conflict rule alone**, on the unchanged baseline replay `fin-blind`
   (`bun scripts/benchmarks/meetings/diar/finish.ts score --labels fin-blind`, at `fed3e4ca11`). Ear truth reads 101
   right, 6 wrong, 31 blank of 138 lines. With the first answer of each conflict it reads 102, 8, 31 of 141.
2. **The confidence factor**, on the voice groups of `fin-blind` with a group's person taken from its other ear-named
   lines. Of 47 ear-named lines that have a main voice and no single one, 45 are right (95.7 %). The factor claims
   94.5 % on average (log loss 0.178). The plain share claims 89 % (0.211), and no loss of confidence about 100 %
   (0.295). The script was not kept, and the three conflict lines were still in the count.
3. **The guard**, on 92 lines of the record that `dominant-stretch` would turn into samples
   (`bun scripts/benchmarks/meetings/diar/windows.ts --labels a-ds --samples`, at `fed3e4ca11`). Samples, refused, right,
   wrong and unjudged: no guard 92, 0, 45, 10, 37; votes of the answers alone 80, 12, 40, 6, 34; ear-named lines first
   79, 13, 45, 0, 34. With the default sampler the guard refuses 1 of 4 samples, the wrong one.
4. **Blind replays of the eight truth meetings**, with a cold library, against `fin-blind` (engine `f504e7bf80`, scorer
   `69441b6cef`, `finish.ts score --labels fin-blind,w1-blind-full --gate`, exit 0). Right, wrong and blank names:

   | truth | lines | before | after |
   |---|---|---|---|
   | ear | 138 | 101, 6, 31 | 123, 4, 11 |
   | ear, by the old conflict rule | 141 | 102, 8, 31 | 124, 6, 11 |
   | record | 285 | 68, 25, 192 | 147, 53, 85 |
   | record, answers that name one line | 55 | 16, 0, 39 | 31, 3, 21 |

   Applied names on ear truth stay 34 right and 1 wrong, so the whole gain is guesses. Open questions go from 105 to
   96. The three wrong names on one-line answers are new, and nobody has listened to those lines. One replay of the
   first series heard no recording and was scored as if it had; its repeat is in the table, and the gate now refuses
   such a run.
5. **As-is replays of the five answered meetings**, against a control with the engine of the base commit on the same
   copy of the store (`w1-mine` at `bfeb45e107`, `w1-ctl-mine` with `src/meetings` of `2bccdffaf6`). No line that a
   person confirmed changes in either. Open questions end at 134, and at 136 in the control. One meeting asks one
   question more (11, not 10): a guess on one line cuts a room rule's range of many lines into single lines. An older
   replay, `fin-mine`, ends at 94 and is no baseline here, because the control does not reach that number either. The
   reason was not found.

## Rejected

- **Put the main voice into `Hearing.group`.** The sample rules, the support of applied names and the echo rules read
  `group` as "one voice, alone".
- **Ask about the main-voice lines in the group's question.** One answer would then confirm lines on which a second
  person speaks, which is the error that makes a third of the record truth wrong.
- **No loss of confidence, or the plain share.** See result 2.
- **Count the lines instead of the answers in the guard.** One answer about a voice names all of its lines, so it
  would always outvote every correction and confirm itself.
- **Refuse a sample when any answer about the voice names somebody else.** On the same data it refuses more than 60 of
  92 samples, which is two thirds of what the sampler could teach.
- **Take the newer of two ear answers that disagree.** Nothing says that it is the better one.

## Consequences

- A group whose lines of one voice are all decided has no member left, so its main-voice lines get no guess.
  2026-12-22: it now lends them the person whom its answers name, as a guess that asks nothing.
- Only an open range that a rule proposed gets a `heardVoice`. A range that was decided before this change, or that an
  agent stated, never gets one, also not in a later finish: after the as-is replays 0 of 120 decided ranges hold it. So
  the guard protects new answers, and not yet the meetings that are answered already.
  Since [0094](0094-meetings-whole-voice-of-an-answer.md) an explicit backfill hears such a meeting for the guard.
- A ledger that was built before this change has no answer identity. Its record rows count as `record` and never as
  `one-line`; `ledger.ts build` adds it.
- What is left between `dominant-stretch` and the default is the answer that names many lines, and the voice library,
  which still embeds the whole line and not the offered stretch.
- A meeting without lines named by ear has only its answers to contradict a wrong one. There the guard is weaker.

## Note, 2026-12-22 05:18: the rule is on

[ADR 0100](0100-meetings-sample-from-the-clean-part.md) cuts the sample from the offered part and turns
`dominant-stretch` on in the automatic mode. It replaces decision 7 here. A sample of a part supports guesses only.
