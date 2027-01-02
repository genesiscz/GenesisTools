---
status: Accepted
date: 2027-01-01 22:49
---

# The lie meter is computed, and no model sets it

The owner wants a lie meter with a confidence and its clues. ADR 0185 gives no reading a verdict, because research does
not carry one: the clues that differ at all differ by d = 0.2 to 0.7 between groups of people, and nobody measured how
much of that reaches one moment of one person. A model that is asked for a percentage gives one anyway.

## Decision

1. **The meter is a sum over clues, in code** (`src/utils/video/measure/meter`). A clue pushes only when the range of its studies
   leaves out zero and what we read is what the studies counted. Today these are the pitch, repeated words and gaps in
   memory, and two marks on words once a person set them or agreed. A gap in memory counts only when nobody asked for it:
   "I don't remember" in the first 15 words of an answer is a reply, and the studies leave replies out.
2. **It says "how many times more expected in a lie than in a truth", never the chance of a lie.** That chance needs the
   share of lies before anybody looked, which nobody knows for a video. 50 is "says nothing".
3. **What is not known is a range.** The share of a group difference that reaches one moment goes from 0 to 1 (the point
   uses 0.5), two clues overlap by 0 to 0.6 (0.3), and every value moves by its error to both sides.
4. **All clues together are held twice.** Their joint difference stays under 1.22, the most that all clues of a study
   reached (R = .52), and the whole lean stays under what one clue of that size gives at 3 steps. Without the second
   limit, five clues at 3 steps reach 99.8, and five faults of one recording look like a proof.
5. **Three states.** "Cannot say" when a question of the fair comparison is answered with no or nothing was read, a range
   without a point while questions are open, and a point with a range. Code says how often chance makes the highest of
   all moments stand that high.
6. **No hit rate without known truths**: 40 lies and 40 truths of 10 people, four moments of a sitting at most. Until
   then it says "not tested".
7. **A judging model fills in blanks and sets no number** (`src/video/measure/judge`). One JSON file holds the moments, the
   values, the clues and the meter. Only its blanks are taken back, and each is checked: proofs by id, a reason against
   itself, numbers that stand in the named rows, and no word that judges a person or names a feeling. The same blanks
   serve a file that any model filled in and a model of the user's account.

This adds the quantity `memory` ("says that something is not remembered") to the closed list of ADR 0185.

Main disadvantage: the meter moves little. One clue at 3 steps gives 57 (50 to 72), and a user who expects a verdict
gets "says nothing" most of the time.

## Considered

- **A percentage from a model.** Rejected: it changes from run to run, and no clue can be checked against it.
- **Trained weights.** Rejected: there are no labelled videos, and weights of a laboratory say nothing about a podcast.
- **No meter.** Rejected by the owner. A meter that shows its range, its clues and its tests is better than the ones that
  people use now, which show one number.
- **A list of moments sorted by the meter.** Rejected: the top of a long list is mostly chance.
