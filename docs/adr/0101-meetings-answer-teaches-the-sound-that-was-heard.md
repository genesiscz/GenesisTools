---
status: Accepted
date: 2026-12-22 05:54
---

# An answer teaches the sound that it was asked about, and a voice question plays its longest clean sample

An answer to a speaker question gives the voice library a sample. A question about several lines keeps the span from its
first line to its last one, and the learner took every line inside that span. Other people speak between the lines of
one person, so their lines were saved under the wrong name. In the owner's library 101 of the 186 samples that could be
traced lie outside the lines that the answer decided.

The question about a whole voice ([0088](0088-meetings-words-witness-and-agreement.md)) made this much worse, because
its span is most of the meeting. No such question was answered before this change.

## Decision

1. **An answer teaches the lines that it decided.** For a question with targets these are the lines of its ranges, each
   under the label of its range. A question without targets still teaches its own stretch.
2. **A question that carries the proof of its clip teaches that line alone.** No other sound was played.
3. **A question about a whole voice plays the longest clean sample of the voice**, up to 15 seconds, and keeps the proof
   of that sample. So the person hears one voice without a second one in it, and the answer teaches what was heard. The
   sample is a whole line or a part ([0100](0100-meetings-sample-from-the-clean-part.md)). A voice without a sample plays
   the line that it played before, and the answer teaches nothing.
4. **An older sample of a line that its answer did not decide counts nowhere** (`line-not-decided`), for a guess and for
   an applied name. The check runs when a meeting reads the library, on the record of the answer. Nothing is deleted, so
   an Undo of the answer still finds and removes its samples. A sample with a proof names its line and needs no check.
5. **The listing says it.** `voices` and the Meetings window mark such a sample, as they mark one that sounds like
   another person, and the window can show it first.
6. **Whole voices stay off** ([0094](0094-meetings-whole-voice-of-an-answer.md)). See result 3.

A worked example with invented people. Alice speaks at 10:00, Bob at 10:05 and Alice at 10:10. The window asks who has the
voice of 10:00 and 10:10. The answer "Alice" gave her library three samples, and one of them was Bob. Now it gives her the
two. When the question is about a whole voice, the window plays the best nine seconds of it, and Alice gets that sample.

## Results

The scripts and their outputs are in the benchmark store, `experiments/2026-12-22-decided-lines`. All runs were on the Mac.
A sample is right when ear truth, else the other answers, give its voice to the person whose sample it is.

1. **The library of today**, 189 samples: the new rule refuses 38 wrong and 17 right samples. The doubt rule of
   [0089](0089-meetings-doubtful-and-older-samples.md) found most of the wrong ones already. With both rules 70 right and 11
   wrong samples count. Before, 82 right and 19 wrong ones did.
2. **A part of seven seconds or more exists for 29 of the 30 voices** that speak for a minute or more in seven meetings.
   The longest are 5 to 23 seconds.
3. **The next meeting** (`timeline-now.ts`, the engine's naming on saved voices, seven meetings in date order, 5,333 lines,
   a library that starts empty):

   | an answer teaches | questions | lines right without a question | wrong | ear right, wrong |
   |---|---|---|---|---|
   | nothing | 31 | 0 | 0 | 0, 0 |
   | a random clean part of the voice | 22.8 | 2,054 | 0 | 54, 1 |
   | the longest clean part, as decided here | 21 | 2,832 | 0 | 76, 1 |
   | the whole voice (0094) | 20 | 2,844 | 0 | 78, 1 |

   So the setting of 0094 is worth one question in seven meetings, and it stays off.

4. **A blind replay of the seven meetings** (`finish.ts`, labels `merged-3c8d3c4169` and `decided-lines`, the owner's library
   of today): 19 questions before and after, 115 ear lines right, 6 wrong and none without a name before and after. So the
   17 right samples that count no more cost nothing here, and the gain is for the answers that come next.

## Rejected

- **Delete the wrong samples.** The journal of the answer lists them, and its Undo looks for them.
- **Let a sample that somebody moved to another person count.** A new name for a person moves all samples of the old name.
  42 of the 44 moves in the owner's library are one such change, and of the refused samples among them 19 are wrong and
  4 right.
- **Ask about the longest line, clean or not.** An answer teaches only a sound that the engine measured as one voice.
- **Teach all clean parts of the voice.** That is 0094 with more parts to keep.

## Consequences

- 17 right samples count no more. The people keep their other samples, and the next answer gives each a better one.
- A question that a person answered without hearing it (a choice in the list, an agent's text) teaches the same sample.
