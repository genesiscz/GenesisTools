---
status: Accepted
date: 2026-12-22 03:40
---

# An answer can teach the whole voice it names, for guesses only and behind one setting that is off, and a backfill hears the voices of older answers

A line becomes a voice sample only when the sampler hears one clean voice over the whole line. Of 92 lines that seven
blind replays asked about, 0 were clean. So an answer names a voice in its own meeting and teaches nothing for the next
one, although the grouping has minutes of that voice at that moment and drops them after the run.

The guard of [0091](0091-meetings-main-voice-guess-and-ear-truth.md) had a hole on the other side. It reads the voice
that a range keeps (`evidence.heardVoice`), and a range that was decided before that change keeps none. The three
meetings with the most answers hold 120 such ranges and not one voice, so nothing could contradict their samples.

## Decision

1. **An explicit backfill hears the meeting when its decided ranges keep no voice.** The recording stage of a finish
   runs as a preview, and each line of an answer is checked against the voice that leads it now: the person of the
   lines named by ear, else the majority of the answers about the voice, one vote for each answer. No decided item
   changes and no record is written. The learner after an answer never hears a meeting, because that takes minutes. When the
   recording cannot be heard, the check reads only the voices that the ranges kept, as before, and the log says so.
2. **One setting, `meetings.voices.wholeVoices`: `off` (the default) or `answers`.** A project can have its own value
   (`projects.<name>.voices.wholeVoices`). It decides for the project's meetings both whether they teach and whether
   they guess from whole voices. The config doors of the command line, the service and the REPL change it.
3. **With `answers`, a finish keeps the long voices beside the meeting** (`evidence/heard-voices.json`): for each voice
   of 30 seconds or more its vector, seconds, side, track, model and audio digest, and the lines it leads. A backfill
   does it once for a meeting that was finished earlier. The file names nobody.
4. **The sample is worked out at each read and is never saved.** Its origin is `voice`. It holds the vector, the side,
   the meeting and the question, and its id and date come from the answer. There is at most one for a person, a side
   and a meeting: the longest voice. An answer names the voice that speaks most of the lines it decided, by the main
   voice of 0091, so a line without a clean window counts.
5. **A voice that two people claim teaches nobody.** Any person's decision and any line named by ear counts as a claim.
   Here one other claim is enough, not a majority, because one whole voice weighs more than one line.
6. **Only a person's own answer in the window, on the command line or to an approved request teaches a whole voice.**
   An answer in the terminal `listen` session, a line named by ear, a confirm, an agent, a rule and a replayed answer
   do not.
7. **Guesses only.** The strict tier refuses the origin, and the voice library refuses a file that holds one. The
   check of [0089](0089-meetings-doubtful-and-older-samples.md) runs on whole voices: one that is nearer to another
   person counts for nobody. For that check a whole voice and every sample of its person on the same side of the same
   recording are one sound. A whole voice never changes which other samples count.

**No migration is needed.** The voice library keeps version 2 and its bytes. An older build ignores
`heard-voices.json`, because it never opens it. It also keeps the unknown config key in the file.

A worked example with invented people. The window asks who speaks at 12:40. The line has a cough of a second person in
it, so it is not clean. Alice answers "Bob". The line belongs to a voice with six minutes of speech on the call, so Bob
has one whole voice. In the meeting of the next week a call voice sounds like it, and the engine shows "Bob" as a guess
with a percentage and asks nothing. Later Alice says that another line of the first voice is Carol. Then the voice has
two people, and it teaches nobody from the next read on. An Undo of that second answer gives it back.

## Results

The scripts and outputs are in the benchmark store, `experiments/2026-12-22-p15` (its README names each one). The meeting
of 4 December is private and is in no number. Ear truth is a line that a person heard; record truth stands beside it.

1. **The guard on older answers**, on 134 answered lines of the three meetings with the most answers, with the voices
   that a finish at `2defb77e5c` heard. Before, 0 samples were refused. After, 44 are refused and 90 stay. Against the
   person whom ear truth gives the voice, the samples that stay go from 36 right and 28 wrong to 36 right and 10
   wrong. No sample is refused whose voice agrees with ear truth. Eight of the ten that stay wrong rest on one single
   ear line of their voice, so there the truth is the weak side.
2. **Which whole voices the real answers teach**, on the saved hearings of seven meetings. They hold 31 voices of 30
   seconds or more, and six of them get a sample, from 2.8 to 23 minutes long. Ear truth covers two and both are right. Record and words together agree with three more. For one voice the words alone name another person, and nobody
   has listened to it. With the `listen` session there would be eight, three right by ear and none wrong.
3. **Seven meetings in date order**, simulated with the engine's own naming on saved voices, 5,333 lines, 121 of them
   with ear truth and 39 of those not the owner:

   | the library at the start | an answer teaches | questions | lines right without a question | wrong | ear right, wrong |
   |---|---|---|---|---|---|
   | empty | nothing | 31 | 0 | 0 | 0, 0 |
   | empty | the asked line, as if it were always clean | 22 | 2,201 | 0 | 56, 1 |
   | empty | the whole voice | 20 | 2,844 | 0 | 78, 1 |
   | the samples of today, from earlier meetings only | nothing | 20 | 2,844 | 0 | 78, 1 |
   | the samples of today, from earlier meetings only | the whole voice | 20 | 2,844 | 0 | 78, 1 |

   **So with the library of today the setting saves no question.** The people of these meetings already have
   line samples from answers of November, when a sample needed no clean window. It saves questions about a person who
   has no sample yet, and since a sample needs a clean window (17 December) no asked line of 92 gave one.
4. **Strangers.** With whole voices of up to 12 people in the library, an unknown voice gets a name at 65 % or more
   in 0 of 132 tries, and no known person gets another person's name.
5. **One real pair.** The window answers of a meeting of 23 November taught three whole voices of 11 to 23
   minutes, all of them from saved vectors. Two of the three people speak again on 24 November. Named from saved
   voices, with the library that the real reader gives (27 lines with ear truth, 13 of them not the owner):

   | the library | setting | questions | lines right without a question | wrong | ear right, wrong | record right, wrong |
   |---|---|---|---|---|---|---|
   | today | off | 3 | 427 | 0 | 14, 0 | 5, 19 |
   | today | answers | 3 | 427 | 0 | 14, 0 | 5, 19 |
   | the two people have no other sample | off | 4 | 319 | 0 | 14, 0 | 4, 19 |
   | the two people have no other sample | answers | 3 | 427 | 0 | 14, 0 | 5, 19 |

   With the library of today one right guess goes from 67 % to 82 %, and it still asks. For two people met for the
   second time, one question goes away and 108 lines more are right.

## Rejected

- **Save the sample in the voice library.** The library's version would have to change, an older build would refuse the
  whole file, and an Undo or a later answer would have to find and remove a copy. The strict tier would also be one
  missing check away from it. The vectors must be kept with the meeting in any case, because a live answer comes after the
  run that heard them.
- **Remove a sample that an answer contradicts by majority only**, as 0091 does for lines. See decision 5.
- **Let the answers of the `listen` session teach.** They are a person's answers on the terminal, and 42 of the 74
  answers that name one person came from there. The owner's rule for this setting names the window, the command line
  and an approved request, so they stay out until the owner says otherwise. It is one word in `TEACHERS`.
- **Hear the meeting in the learner after each answer.** It takes minutes for each answer.

## Consequences

- With the setting off nothing is kept, and a test compares the profiles that a meeting reads with and without it.
- `voices` lists only the library, so it does not show whole voices. The counts of a finish report do
  (`profiles.guess`).
- 2026-12-22: since [0101](0101-meetings-answer-teaches-the-sound-that-was-heard.md) an answer about a voice teaches its
  longest clean part. In seven meetings that start with an empty library the setting then saves one question more (20
  against 21), so it stays off.
- Samples that an earlier backfill saved stay in the library. The guard refuses new ones, and it removes none.
- Since [0125](0125-meetings-witnesses-name-and-teach.md) a voice that the facts of its meeting name for sure teaches in the
  same way, by its own setting.

## Note, 2026-12-23 00:56: an unset value teaches where nothing else can

The setting has three states now. `off` and `answers` do what point 2 says. Without a saved value, an answer teaches its
whole voice only in a meeting without a project, which saves no sample, and about a voice that several meetings share
([0128](0128-meetings-one-question-for-a-voice-of-several-meetings.md)). There an answer in the `listen` session counts
too, because it would have given the sample.
