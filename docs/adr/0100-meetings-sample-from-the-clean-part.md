---
status: Accepted
date: 2026-12-22 05:18
---

# The sample of a line with a second voice is cut from its clean part, it supports guesses only, and the automatic mode offers such parts

An answer teaches the voice of the line it was asked about, but only when that line is one clean voice from end to end.
Of the 70 answers that people gave in seven recordings, 0 were about such a line. The rule `dominant-stretch` of
[0077](0077-meetings-sampler-offers-the-window.md) finds a clean part in most of the other lines. It stayed off,
because the voice library cut every print from the whole line and refused the part's key.

A second gap was in joined recordings. A join gives the items of one part new numbers, and the samples of that part
kept the old ones. The reader then looked at another item, or at none.

## Decision

1. **`evidence.cleanWindow` holds a key, or a stretch.** A whole clean line keeps its key, byte for byte. A part is
   `{ key, fromSec, toSec, group }`, and its key is made in a namespace of its own, so neither can claim the proof of
   the other. It is one field and not two, so a part can never stand beside a stale key.
2. **The print is cut from the part.** The print's own seconds are the part's seconds, so `voices`, the service and
   the REPL play and list the part, and none of them needed a change. The cut comes from the track that the proof
   names (`source-mic` or `source-call`). Before, a line with a proof was cut from the recorder's own file where one
   exists, and the proof then refused the print.
3. **Such a sample supports guesses and never applies a name.** The strict tier refuses it with `stretch`. Ear truth
   judges 20 parts and whole lines of people other than the owner, and 1 of them is wrong. That is too few and too
   many wrong for a name that nobody checks.
4. **The part must be spoken by the voice that leads the line** (the main voice of
   [0091](0091-meetings-main-voice-guess-and-ear-truth.md)), when the finish offers it, when the print is made, and
   when another meeting reads it. The guard of 0091 also counts the voice of the part itself, for a question whose
   range kept no voice. The check of [0089](0089-meetings-doubtful-and-older-samples.md) runs on these samples as on
   every other.
5. **One sound counts once.** When the person's whole voice ([0094](0094-meetings-whole-voice-of-an-answer.md)) on
   that side of that recording is admitted, the part steps back (`in-whole-voice`). This is the one exception to the
   last sentence of decision 7 there. When the whole voice is refused, the part counts.
6. **A join keeps the map of the numbers it changed** (`join.parts[].itemIds`, old to new). A sample finds its question
   through it, and it stays in the guess tier (`joined-away`). The part with fewer items can also be the earlier one,
   whose id the joined record keeps, so the map is read for that id too. For a record from before the map, the loader
   rebuilds it from the backup of the join. Without the backup nothing is guessed: the sample stays out.
7. **The other side must be silent in the part, not in the whole line.** A line that starts while the call still speaks
   was refused as a whole, also when its clean part comes after the call ended. The channel proof now asks for a part
   what it asks for a whole line, on the seconds of the part: is the other side silent there, and can the recording
   tell? A whole line keeps the old question, byte for byte. A line of the other side (an echo) stays refused.
8. **The automatic mode uses `dominant-stretch`.** This replaces decision 4 of 0077 and decision 7 of 0091. Both of
   their reasons are gone: the sample is cut from the part, and the real answers teach no wrong sample on ear truth.

**No migration of the voice library is needed.** Its schema does not change. An older build compares the stretch with a
key, finds them different, and refuses the sample.

A worked example with invented people. The window asks who speaks at 12:40. The line is nine seconds long, and Carol
says "yes" in its first second. Alice answers "Bob". Bob has a sample from 12:41 to 12:47, and `voices` plays those six
seconds. Next week a voice that sounds like it gets "Bob" as a guess with a percentage. If Alice later says that two
other lines of that voice are Dave's, the sample is refused from the next read on.

## Results

The scripts, their outputs and a README are in the benchmark store, `experiments/2026-12-22-p18`. All runs were on the
Mac, in the worktree of this change, at `12a4250650`. The private meeting of 4 December is in no number. The voices are
those of the replay `merged-1f19be016a` (seven meetings, 6,238 heard lines), and the truth is the ledger of 2026-12-22.

1. **What the real answers teach** (`taught.ts`): each answered question gets the proof that a finish writes for its
   line, then the engine's own code makes the prints with its guard.

   | | before | after |
   |---|---|---|
   | answers of a person that name one speaker | 70 | 70 |
   | asked lines with a proof | 0 | 24 |
   | samples | 0 | 22 (108 seconds) |
   | ear truth: right, wrong, not judged | 0, 0, 0 | 15, 0, 7 |
   | of the right ones, not the owner | 0 | 5 |
   | the other answers about the voice: right, wrong, not judged | 0, 0, 0 | 20, 0, 2 |
   | people with a sample | 0 | 9 |

   Two of the nine people have no sample in the library but those of these answers. Of the 46 lines without a proof,
   32 are refused because the other side speaks, echoes or was not measured, 11 have no clean part, and 3 were not heard.
2. **The offered lines** (`windows.ts`, `ear-windows.ts`): 58 before, 1,730 after. On ear truth 60 lines are accepted:
   58 right, 1 wrong, 1 not judged. 21 of the 60 are not the owner: 19 right, 1 wrong, 1 not judged. (0077 counted 55
   on five other replays, 0 wrong.) The wrong one is a line of a room recording in which the person whom ear truth
   names speaks for a moment and another person leads. The samples of all answered lines, judged by ear, are 39 right
   and 3 wrong without the guard, 38 and 1 when only answers vote, and 39 and 0 with the lines named by ear.
3. **The next meeting** (`timeline-now.ts`, the engine's naming on saved voices, meetings in date order, 5,333 lines,
   121 with ear truth):

   | the library at the start | an answer teaches | questions | lines right without a question | wrong | ear right, wrong |
   |---|---|---|---|---|---|
   | empty | nothing (before) | 31 | 0 | 0 | 0, 0 |
   | empty | a part, for the 31 % of answers of result 1 | 27.6 | 950 | 0 | 32, 1 |
   | empty | a part, for every answer | 22.8 | 2,054 | 0 | 54, 1 |
   | empty | the whole voice (0094) | 20 | 2,844 | 0 | 78, 1 |
   | the samples of today | nothing, or a part | 17 | 3,624 | 0 | 83, 2 |

   So the change is worth something for a person whom the library does not know. It is worth nothing for the people
   who have samples today. The one wrong ear line is the same line in every row that names anybody.
4. **Strangers** (`stranger.ts`): in a library of one part for each voice and meeting, a voice of nobody in it gets a
   name in 0 % of the tries, at every size and from 50 % on. With the saved samples of today it is 8 to 17 % at 50 %.
5. **A blind replay of the seven meetings with each sampler**, on the same commit
   (`finish.ts run --record blind --sample <sampler>`, then `finish.ts score --labels p18-control,p18-stretch --gate`,
   exit 0). No shown name of the 7,103 lines and no question differs. Both runs read 115 right and 6 wrong of 121 lines
   on ear truth, and both ask 23 questions. The clean windows go from 58 to 1,730. Of the 23 asked lines, 5 offer a
   sample and 1 did before. Result 1 on the hearings of this replay gives the same output, line for line. The replay
   `merged-1f19be016a` asked 19, and the four more are no effect of this change: the scratch store of these two runs held
   only the seven meetings, and the word witness ([0088](0088-meetings-words-witness-and-agreement.md)) learns how a person speaks from
   every other meeting. On a full copy of the store the two meetings with the extra questions ask as many as before. The
   benchmark now refuses to compare two replays whose stores differ this way.
6. **The other side is asked about the part** (decision 7), on the Mac at `0271bba335`, on a full copy of the store, blind
   replay `merged-3c8d3c4169` against `merged-1f19be016a`; the scripts are in `experiments/2026-12-22-part-side`. Both ask
   19 questions, both read 115 right and 6 wrong of 121 lines on ear truth, and the gate holds.

   | | before decision 7 | after |
   |---|---|---|
   | offered lines | 1,730 | 2,517 |
   | offered lines on ear truth: right, wrong, not judged | 58, 1, 1 | 71, 1, 2 |
   | answers whose line gives a proof, of 70 | 24 | 30 |
   | samples of the real answers | 22 | 27 |
   | other answers about the voice: right, wrong, not judged | 20, 0, 2 | 24, 0, 3 |
   | people with a sample | 9 | 11 |

   The one wrong line is the same one. By the ears on other lines of its voice, 18 of the 27 samples are right, 8 are not
   judged and 1 is contradicted. That one is right after all: the contradicting line has both sides speaking at once, 14
   answers name the same person as this one, and the sample is nearest to that person's voice in other meetings.

## Rejected

- **Let a part apply a name.** See decision 3.
- **A second evidence field beside the key.** Every place that sets `cleanWindow: false` would have to clear both.
- **Store the part in the voice library's sample.** The print's seconds already say it, and a new library version would
  make an older build refuse the whole file.
- **Renumber the samples when recordings are joined.** The library is shared by all meetings, and an Undo of the join
  would have to write it back.

## Consequences

- An answer from before this change is not taught again from a part. An item without the key teaches its whole line for
  guesses, as before, and an item with `false` teaches nothing until it is asked and answered again.
- A line in which the other side speaks through every clean part still teaches nothing. With 24 of the 70 answers that is
  the largest group of asked lines without a sample.
- The one joined recording that exists today gains nothing. Four of its five moved samples already found their question,
  because its numbers did not change, and the fifth has no question. Its backup is gone, so the loader has nothing to
  read.
- With `guessFrom: assignments`, a line that a person named by ear can teach from its clean part too.
