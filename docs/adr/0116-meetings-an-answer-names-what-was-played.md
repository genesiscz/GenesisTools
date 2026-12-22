---
status: Accepted
date: 2026-12-22 18:31
---

# A speaker answer names the lines that its clip plays, and no other line

A person hears a clip and says who speaks. The program confirmed more than that clip, in two ways.

- A question about a long stretch plays at most 30 seconds, and the answer confirmed every line of the stretch. Of the
  56 open questions about several lines in the owner's store, 39 play only a part: 55 of 434 lines.
- An answer also confirmed other open questions with the same label and the same names on offer, anywhere in the
  meeting. A room microphone has one label for everybody, so such a question can be about the other person. The rule once
  asked for the same start and end too. A later change lost that condition, and its test could not fail.

A confirmed name counts as heard by a person. It teaches the voice library, it outvotes the sound, and nothing asks
about it again. Of 18 lines that older answers named without playing them, and that somebody judged by ear later, 7
were right, 9 were wrong and 2 held several people.

## Decision

1. **The answer confirms the played lines.** The played part is what `planMoment` cuts for the question, from one
   function (`played-part.ts`), so the player and the answer cannot disagree. A line counts as played when half of it, or 3
   seconds of it, is in the part.
2. **The other lines of a range stay open.** They get a range of their own with the guess and the percentage they had
   (`evidence.notPlayedBy`). A range with no played line leaves the question. Undo joins everything again.
3. **When the question is about one whole voice, its other lines take the name as a guess**, as sure as the engine's own
   rule makes a voice with so many answered lines (`answeredShare`: 67 % after one line, 80 % after three). This changes
   item 5 of [0088](0088-meetings-words-witness-and-agreement.md) and of
   [0090](0090-meetings-voices-at-a-shared-microphone.md), where the answer confirmed every line of the voice.
4. **No other question closes and no other range gets the name.** The answer is evidence for the next guess of the
   engine. A word answer still settles the same word elsewhere.
5. **"None of these" refuses the played lines only**, and a contradicted answer
   ([0098](0098-meetings-contradicted-answers-ask-once.md)) changes on the played lines only.
6. **Without a readable transcript** a stretch longer than the clip is not decided, and the answer says why.
7. **The rows say it before the answer**: "It names 3 of 8 lines, the ones its clip plays".

A worked example with invented people. Alice and Bob share one microphone for two minutes, on eight lines. The question
plays 0:20 to 0:50, and the owner says "Alice". Three lines are Alice now. The other five still show "Bob 45 %", and the
next run of the engine guesses them again with three heard lines of Alice.

## Results

On a copy of the owner's store, each of the 289 open speaker questions answered with its first choice, one at a time:
the answers confirmed 2,428 lines before and 298 after, and closed 140 other questions before and none after. One
question decides nothing, because its clip is of another line.

## The past

`items recheck` brings the answers from before this rule under it, with the functions that a new answer uses. It
previews, `--apply` writes after a backup, and `--undo` takes its token. The journal holds every item from before each
answer, so nothing is guessed: the lines outside the clip, the raised ranges and the settled questions get those states
back. A question whose clip plays none of its lines is open again, because a new answer to it is refused. A line that a
person decided in another way stays.

On a copy of the owner's store with 101 meetings it finds 97 lines, 34 raised ranges and 5 questions, in 5 meetings and
7 seconds. A second run finds none, and the Undo gives back every item.

**Not every one of these lines was unheard.** Until 2026-12-22 the clip of a speaker question was not cut at 30 seconds.
Of the 97 lines, 8 were in no clip, 6 in a clip of up to 30 seconds, 44 in one of up to 150 seconds and 39 in a longer
one, of up to 43 minutes. No record says how much of it was played. The names are still poor: 11 of the lines that the
clip of today leaves out were judged by ear later, and 2 had the right name, 7 a wrong one and 2 held several people. A
person had corrected 9 of these 11 already, so the recheck leaves those 9 alone.

Of the 97 lines, 28 had a guess of 70 % or more for somebody else before the answer. That guess shows as a plain name
again.

A decision from before the journal has no state to go back to, so it stays.

**An answer with fewer lines is the same answer.** The recheck shortens the list of lines in the answered question, and the
rule that asks "did a person decide this?" compared the whole item. So the answer lost its person, and the voice samples
that it had taught supported no guess any more: on the copy, 57 of 58 such samples, and the samples that one meeting
could use fell from 130 to 65. The rule now leaves the list out of the comparison (`authority.ts`), and the same meeting
can use 124.

## Rejected

- **Play the whole stretch.** Some stretches last many minutes, and a person stops to listen.
- **Copy the name with a lower percentage to the look-alikes.** The label and the two names say nothing about the voice.
- **A second question for the other lines.** The engine guesses them again, and a guess with a percentage is good enough.
