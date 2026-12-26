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

## The next run keeps what the answer said of the voice (added 2026-12-26 05:35)

Decision 3 lent the answered name to the rest of the voice, and the next run took it back. In a meeting without a
project the answered lines never reached the step that names voices. In every meeting the call, the saved voices and the
facts named the voice again without a look at the answer. So a voice of 148 lines showed the refused name at 92 % again,
with no question open. "None of these" refused the played lines, and the rest kept the refused name at 95 %. An answer
that agreed with the engine lowered the lines from about 95 % to 67 % until the next run.

1. **An answer about a whole voice stands before every other name of the voice** (`AnsweredVoices.ts`), when the played
   line sounds like the voice: its nearness is 0.4 or more, the limit of
   [0129](0129-meetings-a-line-is-judged-by-its-own-sound.md). The other lines keep a guess of 67 % at most, as in
   decision 3. No line that nobody heard is confirmed.
2. **The names that the question proposed are off the voice**, whatever finds them again. "None of these" also takes off
   everybody whom the question offered. This changes decision 5: the played lines are refused, and the others lose the
   guess and show a number. It is a guess that goes, so a line that somebody confirmed keeps its name.
3. **When the played line does not sound like the voice, the answer names that line alone.** The voice then shows no name
   at more than 60 %, and one more question plays another clip and says why. After the second answer nothing asks again.
4. **An answer that agrees never lowers a line.** The higher of the two percentages stays.
5. A line that somebody named without a question about the voice counts as before, below the names that rest on the
   meeting's own answers.

The nearness tells the voice of a line well enough: of the judged lines whose voice has other judged lines, 177 of 194
with a nearness of 0.4 or more are the person of the voice, 2 are somebody else and 15 hold several people. Under 0.4 it
is 6 of 12.

**Measured** on blind copies of eight meetings, from the same start for the old and the new code. A voice's own question
was answered 18 times with what somebody heard on one judged line, and the engine ran. The other judged lines count.

- 16 answers agreed with the engine. The other lines were right 492, wrong 27 and without a name 20 before the answer, and
  496, 28 and 15 after the run, with both codes. Plain names or 80 % and more that are right: 378 with the old code after
  the run, 383 with the new one. Right after the answer 1,522 lines of the answered voices fell with the old code, and
  none does now.
- 2 answers spoke against the engine. The old code changed nothing on the other lines. The new one gives them the
  answered name, and each time one judged line of the voice that was right is wrong now, as a guess of 67 % or less (71
  right and 5 wrong before, 69 and 7 after). Two answers say little about how often a person who contradicts the engine
  heard a line of somebody else in that voice.
- Three voices of 148, 364 and 53 lines whose question was answered against the engine: the refused name is on no line of
  the voice after the run. Before, it was back at up to 97 %.

## One answer against a voice that is sure of somebody else (added 2026-12-26 05:39)

The samples of other meetings alone can be sure of a voice (80 % or more), and one answer about its clip can name
somebody else. The clip is one line, and a voice of an hour can hold a line of another person. In the 18 answers that were
replayed on 8 judged meetings two were of this kind, and both put a wrong name on a line that was right.

Such an answer names the line that was played. The voice keeps its name at 60 % at most, and one more question plays
another clip (`doubtedAnswers`, `secondClipQuestions`). The second answer decides, whichever way it goes. "None of these"
still takes the refused names off the whole voice at once, because a refusal gives nobody a wrong name.

Rejected: let the one answer win, as before. Two cases are little evidence, but the price is one question, and only when a
person and a sure voice disagree.

## A saved answer can ask back once (added 2026-12-26 06:00)

Two answers were taken in a way that the person did not mean, and nobody was told.

- A new person typed as one word ("Petr") stayed a comment. One word is no safe name: it can be "Music", or a Petr whom
  the meeting knows.
- A comment said "exactly as you suggested", and the answer a moment later picked the other choice. The answer counted.

1. **The answer is saved as before, and the reply carries a `check`** (`answer-checks.ts`): a short question and two or
   more choices. A choice with an `action` is made by sending that action as a decision. It replaces the saved answer in
   one entry (`replaces`), so one Undo brings the first answer back. A choice without an action keeps what was saved. A
   client that does not know the field loses nothing.
2. **One word that names nobody asks who it is**: each known person who has that name, then a new person. Only the action
   with `newPerson` names a new person by one word. The word needs a capital letter and must not be one of the words
   that no name has ("Unclear", "Nobody"). Two unknown words in one answer are asked together.
3. **"As suggested" asks when the answer is not the suggestion.** The suggestion is the asker's proposal, or else the name
   or the word of the engine. The comment can come with the answer or before it. A changed answer is a new decision, so
   the comment of the first one does not count again.
4. **Every door asks**: the listening round and `listen --answer` in a terminal, the reply of the service, and the REPL
   (`items.answer`). An agent gets the command of each choice and shows them to the person.

Rejected: refuse the answer until somebody replied, because an older window would lose the words. Also rejected: take one
word as a new person at once, because every "Music" would be a person of the meeting.
