---
status: Accepted
date: 2026-12-22 00:50
---

# A sample that sounds like another person counts for nobody, and migrated, moved and joined samples support guesses

The voice library held 189 samples, 30 of them of the owner, and a new meeting used 2 or 3 of those 30. The rest failed
a check of form. A sample from the old store has no learn receipt, a sample that a correction moved has lost the claim
of its first decision, and a sample of a recording that was joined into another one names a meeting that is gone.
Another sample was saved under a second spelling of a seated person, and a name that leads to two owners selects neither.

To admit them all is not safe. About one saved sample in four sounds like another person, mostly because one answer
about a long stretch also named the lines of other speakers. Nothing compared a sample with the other people. So the
check and the admission are one decision.

## Decision

1. **A sample is doubtful when it is nearer to another person's average than to its own person's**
   (`doubtfulSamples`, `src/meetings/lib/engine/learning/doubtful-samples.ts`). The other person needs five samples or
   more. The own average leaves the sample out, and both averages leave out every cut of the same sound. The rule has
   no threshold and reads no truth. The only sample of a person is never doubted.
2. **Both tiers leave a doubtful sample out, with the reason `sounds-like-another`.** Only samples that may count for
   the scored meeting are compared: none of its own recording, none that a person withdrew, none that another check
   refuses.
3. **The mark is computed and not stored.** A new sample that fails is saved like any other, and from that moment
   `voices.list` (CLI and REPL) names the person it sounds like (`soundsLike`). Nothing is deleted, no owner changes.
4. **The guess tier admits three more kinds, each with a reason of its own.** The item must be confirmed now, by a
   decision of a person that `authorityAt` accepts, and each check of the item's window and voice still runs.
   - `migrated`: a sample of the old store whose item still names the sample's person.
   - `moved`: the newest `correct` receipt about the sample gives it to its owner. The check of
     [0091](0091-meetings-main-voice-guess-and-ear-truth.md) then counts the correction as one vote for that owner.
   - `joined-away`: the item and the journal are read from the joined record. The joined meeting itself, and every copy
     of it, still refuses the sample as `same-recording`.
5. **The strict tier admits nothing new.** The three reasons are guess-only, also when the window key fits.
6. **For guesses, a library owner that is another spelling of exactly one seated person is that person**
   (`seatSpellings`). The rule for names is the one the seats use (`sameName`, or a merge of the people book). The link
   is a people merge that lives for one read. A spelling that fits two seated people joins nobody, and spellings that
   lead to two addresses join nobody.

## `meetings.voices.guessFrom` keeps its meaning

[0079](0079-meetings-person-samples-as-guesses.md) says that `answers` admits "only answered questions and
confirmations". The three kinds are that. All 87 migrated samples rest on a question that a person answered in the
window or while listening. A moved sample rests on such an answer too, and a correction then named its owner. A joined
sample has its learn receipt. So they pass under `answers`, the owner's value, and no setting changes. Hand enrolments
and ear-named lines still need `enrolments` or `assignments`.

A `correct` receipt does not say who made the correction, and an agent can run `voices move`. The item under the sample
is therefore still required to be a person's decision.

## Two guards that see different things

- `contradictingPerson` (0091) compares **decisions** about one voice **inside one meeting**. It finds a wrong answer
  also when the library knows neither person. It sees nothing in a meeting whose ranges hold no `heardVoice`, which is
  every meeting finished before it.
- `doubtfulSamples` compares **sounds across the library**. It finds a wrong label in an old meeting and a mixed cut.
  It cannot judge a person with one sample, or a rival with fewer than five.

A sample must pass both.

## Results

On the Mac, on saved vectors of seven meetings (10 to 24 November) with `RecordingProfiles.read` and `nameGroups` of
this change against `17e3a74f4d`, in a scratch home without sound, library revision 72. The engine itself did not run.
121 ear lines have a vector, 39 of them are not the owner. "Join kept" keeps a same-side guess when the any-side pass
names the same person (w_u89mh5pv, not part of this change). Without it no guess of this table but one voice is sure.
Script: `~/.genesis-tools/benchmarks/meetings/experiments/2026-12-22-p10/measure.ts`.

| Candidates, join kept | | Before | After |
| --- | --- | --- | --- |
| the people of the meeting | owner's voice, m0 to m6, % | 79 65 30 67 51 85 30 | 96 95 95 94 92 96 96 |
| | lines at 80 % or more, right / wrong | 1,791 / 0 | 3,624 / 0 |
| | every guess, ear truth, right / wrong (not the owner) | 94 / 2 (16 / 1) | 96 / 2 (18 / 1) |
| | every guess, record truth, right / wrong | 139 / 49 | 160 / 45 |
| everybody in the library | lines at 80 % or more, right / wrong | 1,090 / 307 | 3,429 / 0 |
| | every guess, ear truth, right / wrong (not the owner) | 58 / 38 (16 / 1) | 96 / 2 (18 / 1) |
| everybody, also as a seat | lines at 80 % or more, right / wrong | 925 / 0 | 3,264 / 0 |
| | every guess, ear truth, right / wrong (not the owner) | 56 / 40 (16 / 1) | 96 / 4 (18 / 1) |

- With the join as it is, the owner reads 96 95 95 94 92 96 95 %, and the counts of every guess are the same.
- At 80 % or more, ear truth goes from 34 right and 1 wrong to 83 right and 2 wrong (people of the meeting). The second
  wrong line already had the wrong guess before, under 80 %.
- The strict tier holds 0 samples in every meeting, before and after, so it applies 0 names.
- The spelling rule names one voice of 159 lines that had no name (right by ear truth, 67 %).
- Samples doubted in the whole library, 64 of 189, by person: A 24 of 43, the owner 7 of 30, D 7 of 28, K 7 of 24,
  L 3 of 22, N 8 of 14, E 6 of 12, J 2 of 2, and none of the 14 samples of the other six people. One check takes 16 ms.

## Rejected

- **Write learn receipts for the old samples.** It invents a history that no journal holds.
- **Keep moved samples out**, because 32 of 39 were nearest to somebody else in a first count. The doubt rule takes
  those away. Without the moved samples ear truth is the same, and record truth falls from 160 right and 45 wrong to 146
  and 44.
- **Compare a sample with its own person only.** Wrong samples of one person agree with each other: the check at 0.45
  flags 13 and misses 58.
- **Store the mark on the sample.** The library's schema is strict, so a build from before this change could not read a
  library with one marked sample. A stored mark is also wrong as soon as a correction or a new sample moves an average.
- **Merge the spellings in the library.** A wrong merge would teach a voice; only a person merges owners.

## Consequences

- The rule costs good samples: a first count found 47 clearly wrong labels, and the rule flags more than that. A person
  with few or mixed samples loses most (N, J).
- When most samples of a person are wrong, the average is wrong too, and the right samples look doubtful.
- A joined recording whose items got new numbers keeps the old number in its samples. The receipt then finds no
  decision, and the sample stays out.
- A sample learned from an answer that the owner approved through a request stays out as `inactive-authority`, as
  before (5 samples), because this read supplies no approvals.
- The saved support of a strict name covers the samples of its own candidates, so a later sample of a third person
  that raises a doubt does not reopen that name.
