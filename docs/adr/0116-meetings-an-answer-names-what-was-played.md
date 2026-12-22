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

## Rejected

- **Play the whole stretch.** Some stretches last many minutes, and a person stops to listen.
- **Copy the name with a lower percentage to the look-alikes.** The label and the two names say nothing about the voice.
- **A second question for the other lines.** The engine guesses them again, and a guess with a percentage is good enough.
