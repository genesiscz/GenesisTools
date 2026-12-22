---
status: Accepted
date: 2026-12-22 18:40
---

# The samples that a person heard judge the samples that nobody heard

Two checks keep a saved voice sample out of every comparison: its answer did not decide its line
([0101](0101-meetings-answer-teaches-the-sound-that-was-heard.md)), or it sounds like another person
([0089](0089-meetings-doubtful-and-older-samples.md)). The owner then played 109 of the 189 samples of the library: 37
right, 55 of another person, 11 with several people and 5 unclear, and one that the library does not hold any more. The
two checks doubted 60 of the 66 bad samples, and also 23 of the 37 right ones. Neither check uses what he heard
([0113](0113-meetings-a-person-who-heard-the-sample.md)), although a sample with a known voice is the best comparison
that the library has.

## Decision

1. **The heard samples of a person are compared with each sample that nobody heard** (`judgeSamples`,
   `src/meetings/lib/engine/learning/doubtful-samples.ts`). A person takes part with two heard samples or more, as their
   average. Cuts of the same sound are left out, as in 0089.
2. **Nearest to its own person: the sample is trusted**, also when its answer did not decide its line and when the
   check of 0089 doubts it. **Nearest to another person: it is doubted**, and the listing names that person. Two heard
   samples of a rival are enough here, where 0089 asks for five samples that nobody heard.
3. **A sample whose own person has fewer than two heard samples keeps the checks of today.**
4. **There is no margin.** The nearer person wins. Two is the least number that makes an average, not a tuned number.
5. **A trusted sample that another check doubts supports a guess only** (`near-heard`), as a heard one does. A name that
   is applied never rests on this comparison. The other refusals (`contradicted`, a window that is not clean) stay,
   because they speak about the answer or about a second voice, and not about the nearest person.
6. **Samples that count for nobody are left out of the averages of 0089**, also those that rule 2 doubts.
7. **The listing says why.** `nearHeard` is the number of heard samples behind the judgement: those of `soundsLike`, or
   else those of its own person. The CLI and the Meetings window write "Near the 14 samples of this person that you
   heard".
8. **`line-not-decided` asks for the line and not for the second.** A line of another label between the first and the
   last second of a decided range is not decided (`linesOfRange`, as teaching does). The record's own copy of the
   transcript says which lines are its own. A record without a copy is still judged by its seconds.

A worked example with invented people. The owner played six samples of Alice and four of Bob. An old answer "Alice"
also saved a line that it was not about. The line is nearest to Alice's six samples, so it counts again, and the list says
so. Another line of the same answer is nearest to Bob's four, so it counts for nobody, and the list names Bob.

## Results

On the Mac, on a copy of the owner's library from before its repair. Each played sample was judged with its own verdict
hidden and under the owner that it had. The other played samples had the owner that he named. The scripts call
`judgeSamples` and `otherLineCheck` of this change.

| Judged by | right: trusted | another person: doubted | several people: doubted |
| --- | --- | --- | --- |
| the checks of today | 15 of 37 | 54 of 55 | 7 of 11 |
| this rule, all other heard samples | 32 of 37 | 54 of 55 | 5 of 11 |
| the checks of today, heard samples of other meetings only | 14 of 37 | 54 of 55 | 7 of 11 |
| this rule, heard samples of other meetings only | 20 of 37 | 54 of 55 | 7 of 11 |

- The heard samples decided 32 right samples (28 trusted, 4 doubted) and 47 of another person (47 doubted, 45 of them
  with the right name). The checks of today decided the rest, because the own person had fewer than two heard samples.
- With other meetings only, the heard samples decided 16 right samples (14 trusted) and 10 of another person (all
  doubted). A new person therefore gains nothing until somebody plays two of their samples.
- The check of the line refuses 77 of 189 samples and not 67. By ear the 10 new ones are 7 of another person, 2 right
  and 1 unclear.
- **The repaired library** (178 samples, 93 heard, 85 not): no sample changes sides, and the same 167 samples support
  guesses. 69 of the 85 are now trusted because of heard samples, and 5 are doubted with a name (4 of them had none).
  The gain is for the samples that come next.
- **A blind replay of three meetings** (`scripts/benchmarks/meetings/diar/finish.ts`, `--library cold --record blind
  --arm global`, the repaired library, this change against `f7ecdeaa48`): all 2,544 lines have the same name and state.
  By ear 58 lines are right and 6 wrong before and after, with 9 questions both times.

## Clips with several people

This rule does not find them, and it doubts two fewer than the checks of today. A voice that is mostly one person is near
that person. A margin would not help: 7 of the 11 have a margin under 0.1, and so do about 12 of 32 right samples.

Nothing is added for them, because the engine does not make them any more. The present sampler
([0100](0100-meetings-sample-from-the-clean-part.md)) ran again on the saved voice intervals of the same 11 lines. It
refuses **11 of 11**, each time because the main voice has less than 80 % of the speech. Three replays of the recording
stage agree, and a fourth refuses 8 and has no voice row for the other 3. All 11 were saved from questions that were asked
before the engine measured a clean window. Of the 37 right samples the sampler still offers a part of 8 lines.

## Rejected

- **A margin.** It has to be chosen on these 109 answers, and it does not separate the clips with several people.
- **One heard sample is enough.** One sample is one microphone and one moment, and not a person's average.
- **Doubt a sample whose own person has no heard samples when it is near another one's.** The nearest known person is
  not the right one when the real one is unknown.
- **Save the judgement.** The next heard sample can change it (0089).

## Consequences

- Each played sample improves the judgement of all others. A wrong verdict of a person also harms them.
- A right sample near another person's heard samples is doubted (4 of 32). A person who plays it settles it (0113).
- The check of the line reads the transcript copy of the meetings with old samples once for each read of the library.
