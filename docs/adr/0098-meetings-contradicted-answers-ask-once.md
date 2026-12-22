---
status: Accepted
date: 2026-12-22 04:18
---

# Lines that an old answer gave to the wrong voice ask one question for each pair of people

One answer about a moment can confirm a name on many lines. The engine never questioned a confirmed line, so a wrong
answer stayed. In a blind replay of seven meetings, 24 of 110 answers in the record had a line that the engine gives to
somebody else at 80 % or more. In one meeting the owner's own voice stood under the name of a colleague in the room.

## Decision

1. **One question for each pair of people in a meeting: whose voice is heard, and whom the answer named.** It says how
   many lines, names both people, plays the line with the most clean speech, and offers the two people first
   (`engine/review/ContradictedAnswers.ts`). The pair stays asked whatever became of the question. A question whose
   contradiction goes away closes, and the same question opens again when the contradiction returns.
2. **A line counts when all of this holds.** Its name comes from a confirmed range, or from an answer that was copied to a
   look-alike line (`propagatedFrom`), which the transcript shows plainly too. One voice holds 60 % of the line's speech and
   speaks 2 s of it alone and clearly. That voice belongs to another person (point 3). The lines of the pair hold 5 s of such
   speech together.
3. **What names the voice must not come from the answer it contradicts.** The sound of a run cannot be used as it is: this
   meeting's answers win over its samples (`nameGroupsByAnswers`), the samples they taught lie in the library, and a voice
   whose lines are all decided gets no name at all. So a run also names each voice from the samples of other meetings and the
   call alone (`NamedVoice.withoutAnswers`), and joins that with the words, whose profiles already leave this meeting out. In
   this order:
   - a sure name for the answered person supports the answer, and nothing is asked;
   - `ear`: the person of the lines that somebody named by ear in this voice;
   - `voice`: that name without answers, at 90 % or more, from both witnesses or from a match on the voice's own side. A
     name from another side or by elimination does not count;
   - `answers`: the person's other answers about this voice, when at least 3 of them, and 3 times as many as for the
     answered person, name one other person. One answer is one vote, however many lines it named.
4. **A person's ear on one line is stronger than an answer about many.** A line of an assignment is left out, and so is a
   line whose answer named that line alone. A line that somebody decides after the question was asked leaves the question.
5. **Another person takes exactly these lines, through the journal.** A range changes when all its lines are among them. A
   longer range keeps its other lines, and the line gets a one-line range over it. The person of the old answer keeps the
   lines, and so does a skip. Undo restores the record as it was. "None of these" and a split are refused, because the lines
   have a name that only another name can replace.
6. **The samples follow the line.** The journal already withdrew the samples of a changed item, but a sample of an answer
   belongs to the question, which does not change when one of its lines does. `transitionAnsweredVoiceSamples` now also
   follows the lines of a range, in both directions. The new answer teaches nothing itself, because its lines are spread
   over the meeting.
7. **No door changes.** It is a speaker question like the others: `rows`, `listen`, the window and the REPL's
   `items.rows()`. A Listen round never gives it a known answer, because that answer is the one in doubt.

## Results

The product planner on the hearings of the saved blind replay `merged-2defb77e5c` and on the records of the store
(`bun count.ts`, on the Mac, at `a51cdf88c0`). The replay has the names that no answer of the meeting made.

| Meeting | Questions and pairs | Lines | Evidence |
| --- | --- | --- | --- |
| 10 November | 1 | 2 | voice |
| 11 November | 0 | 0 | |
| 12 November | 1 | 5 | ear |
| 18 November | 0 | 0 | |
| 19 November | 0 | 0 | |
| 23 November | 1 | 2 | ear |
| 24 November | 2 | 12 and 7 | ear |
| **Seven meetings** | **5** | **28** | |

- **The total of 5 s is on a plateau.** 2 s gives 10 questions, 4 s gives 6, and 5, 8 and 12 s give 5. With 1 s for a line
  and for a pair, and 80 %, it is 14 questions: most ask about one short line.
- **The other limits hardly matter here.** 80 % and 95 % give 5 as well. 1 s for a line gives 6, and 2 answers in place of 3
  give 6.
- **Nobody has judged these 28 lines by ear one by one.** The ear truth of the benchmark holds none of them, so the counts say how often it
  asks, not how often it is right.
- **One as-is replay of the 24 November meeting** (`finish.ts run --record as-is`, label `p17-a51cdf88c0-asis`, on the Mac)
  gives the same two questions with the same 12 and 7 lines, and no confirmed item changes. 15 of the 19 lines have a copied
  answer, not a confirmed one. An answer to each question on that scratch copy changed exactly its lines, and Undo restored
  every item.

## Rejected

- **To change the lines without a question.** Record truth is wrong on about one line in three, but the voice is not always
  right either, and a confirmed name is a person's word.
- **One question for each answer or each line.** On 24 November that is up to 19 questions for two facts.
- **The name of the run's own sound.** It repeats the answer back, so the worst case, a voice whose lines are all wrong,
  would never ask.
- **To teach the right person's voice from this answer.** One clip was heard, and the other lines were not.

## Consequences

- While the question is open, the transcript shows what it showed before. A mark on the range would also doubt the other
  lines of a longer range.
- A pair that was answered once never asks again in that meeting, also when a later answer makes the same mistake.
- It needs a run that hears the recording. Without one, no question is asked and none is closed.
