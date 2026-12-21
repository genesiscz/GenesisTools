---
status: Accepted
date: 2026-12-20
---

# A person's answers and a room source's own labels name lines as guesses

After ADR 0075 the owner named 129 lines of five own meetings by ear on the listening pages. A rehearsal of the
automatic finish on those meetings as they are (`finish.ts run --record as-is`) used none of the answers: the open
questions rose from 89 to 139, and the lines without any name rose from 205 to 1616, because in two meetings the
finish replaced the provider's speaker labels with nothing (694 and 777 lines). The strict library tier offered 0
samples to all five.

Five causes, each measured on the meeting of 2026-11-19 (720 lines, 26 answered, nobody remote):

1. The answers reached the records through an agent that relayed the page's export. An assignment an agent gives is
   no person's statement, so no answer seeded anything.
2. An answer is an assignment at the line's start (`fromSec == toSec`). The seed reader took an assignment only when
   it covered the whole line, so even a person's assignment seeded nothing.
3. The record has room seats, no remote seat and microphone tags only. The channel calibration needs tagged call
   segments, found none, and gave no layout, so no line had a seat and no voice naming ran (`lines: 0`).
4. A seed line whose audio is no clean single-speaker sample left the seed set, and with it the answer.
5. Only acoustic groups got names. The provider of that recording already separates its speakers, and its label was
   right on 25 of the 26 answered lines, but no layer read it.

## Decision

1. **A person adopts an agent's assignment by giving it again.** `putAssignments` moves the assignment's time when a
   person actor (`window`, `listen`, `cli`, `request`) gives an identical assignment that no person entry of the
   journal holds yet. A second repeat changes nothing. Agents cannot adopt.
2. **A person's line assignment is a seed.** The seed reader returns two sets: `certain` (training-grade lines, as
   before) and `answered` (the lines a person named, kept also where the audio is no sample). Only `certain` lines
   give a vector.
3. **Answers name a voice group.** `nameGroupsByAnswers` names a group by the majority of its answered lines. A group
   with no answered line is compared with the answered voices of the same meeting (cosine floor 0.45, lead 0.05 over
   the next person, floor 0.55 when only one person has answers). The confidence is the rule of succession,
   `(count + 1) / (total + 2)`, with a ceiling of 0.97, and of 0.75 when the seat has fewer groups than seated people
   (a merged group). The name carries `basis: "answered"`; its band is `sure` from 0.8.
4. **The source's own speaker label is a group.** Inside one seat, the lines of one provider label are a group that
   answers name by the same rule. A line that the label group and the acoustic group both name gets
   `1 - (1 - a)(1 - b)` when they agree. When they disagree it gets the more confident name, the other one as `next`,
   and the band `check`.
5. **A sure answered guess asks no question and applies nothing** (the owner's choice between three options: apply
   the name to the group, ask one question per group, or show a sure guess). The line shows the name with its
   percentage. No sample is saved and no learning receipt is written.
6. **A room-only meeting takes the declared channel order.** A record with room seats, no remote seat, at least the
   calibration minimum of microphone tags, no call tag, and a median microphone share of 0.9 or more on the declared
   microphone channel gets the declared layout, with a reason that starts "room-only meeting:".
7. **A split range leaves no piece on a line that already has a name.** When line proposals replace part of a wider
   range, the rest of that range is kept per line, but not on a line that a confirmed range or an assignment names.
   Before, 9 of the 12 questions that the finish opened on the meeting of 2026-11-19 asked about lines the owner had
   answered.
8. **With nobody remote, the source's label is a guess without any answer.** The room rule (R18) gives a
   shared-microphone line the people of the room as candidates at 0.4, whatever its label says, because a call
   platform labels a line by its account. With no remote seat there is no such platform. When the labels of the
   source then name two or more people of the room (by name, or through the people directory for a nickname), the
   rule keeps the label's person as the line's speaker at 0.6, with the same candidates. The attribution guard marks
   it review-only, so it is never applied and never learnt. With somebody remote the rule is unchanged.
9. **Two names that a people-book merge joins are one candidate of a line.** `onePersonNames` gives the names of a
   meeting that the meeting shows as one person (`meetingNamer`) one stand-in: the merge's own name when the meeting
   holds it, else the first spelling that is not an account. `speakersFor` keys seats, stays, coverage and choices
   by that stand-in. The voice labeler maps every name it brings from elsewhere (a voice owner, an answer, a stay,
   a seed) through the same function (`LabelContext.personName`) before it compares the name with a candidate, and
   the "several remote people" question maps its seats the same way. A name with no second spelling in the meeting
   stays as the record holds it, and the record itself is not rewritten.

## Results

All numbers come from `scripts/benchmarks/meetings/diar/finish.ts run --arm global --record as-is`, then
`rehearsal`, on the Mac, on scratch clones of the five answered meetings. "Before" is each meeting as it is, "after"
is the same meeting after the automatic finish.

1. The five answered meetings, 5942 lines, 89 open questions and 205 lines without a name before the finish. After
   the finish (open questions; lines with a guess, with the source's name, without a name; the 1243 confirmed lines
   and the names on the 367 truth lines are the same in every row, and `changed` is 0 in every row):
   - before this decision (`4c6e396130`, answers given by an agent): 139; 1333, 141, 1616.
   - after it, answers still given by an agent (`582cbc8b7b`, label `final-plain`): 135; 2224, 743, 125.
   - after it, the same answers repeated by the person (`582cbc8b7b`, label `final-mine`): 120; 2239, 729, 124.
2. The meeting of 2026-11-19 alone (732 lines, 26 answered, nobody remote), same three rows: 23 questions and 694
   lines without a name; 10 and 4; 3 and 4. With the person's answers 376 lines carry a guess, and 358 of them are
   `sure`.
3. The questions that stay open after the last row, by rule set: 64 that ask where the voices change inside a
   line, 34 about a range an agent stated, 12 where a voice guess meets another rule, 4 of the room rule alone, 6
   others. Decision 7 removed 9 questions on the meeting of 2026-11-19. Decision 8 changed the row without a
   person's answers on the two meetings with nobody remote: 591 and 777 lines without a name before it (label
   `rehearsal-newcode` at `dd80368081`), 4 and 21 after it.
4. Blind replay of eight ledger meetings (no answers, cold library; `finish.ts run --arm global`, then `score`), 426
   truth lines. Names: right 43, wrong 10 before and after. Guesses: 99 right and 19 wrong at `dd80368081`, 127
   right and 23 wrong at `582cbc8b7b`. The gain is the two meetings with nobody remote: 3 right and 0 wrong to 25
   and 1, and 8 and 0 to 14 and 3. Questions 104 and 105.
5. A hold-out of the answers. A scratch home kept every second answer of each person and meeting as the person's
   own (67 lines) and held 62 back; `finish.ts run --record as-is` at `582cbc8b7b` (label `holdout`), then the shown
   name of each held-back line against its answer, with one nickname folded by hand. 46 lines show a plain name
   (confirmed earlier, the source's, or another rule's): 45 right, 1 wrong, and that wrong name was in the record
   before. 16 lines show a guess: the 8 at 80 % or more are all right, and of the 8 below 80 %, 4 are right and 4
   wrong. No held-back line stays without a name.
6. `tsc-rs --noEmit -p tsconfig.json` exit 0 and `bun run test src/meetings src/utils/meetings
   scripts/benchmarks/meetings` 1952 pass, 0 fail, on the Mac checkout at the tree of `582cbc8b7b`.
7. Decision 9, on the Mac checkout. The rehearsal of the five answered meetings (`--record as-is`, labels
   `final-mine` at `582cbc8b7b`, `fold3b-mine` at the tree of `ffbb12cadd`, `fold5-mine` at the tree of
   `e211a5b8fe`): open candidate ranges that list one person twice 624, then 294, then 0 (the 18 ranges whose
   candidates were one person are gone); no line lost its name; 3 unknown lines became guesses; open questions 120,
   then 122, then 121 (four voice groups of one meeting are now named by elimination and ask for a check; 2 guess
   lines there changed from one person to another at 73 %, with no truth line on them); person-confirmed lines
   changed 0; truth 355 right and 4 wrong in all three. The blind run of eight meetings (426 truth lines, labels
   `blind-final` at `582cbc8b7b` and `blind-fold3` at the tree of `ffbb12cadd`): applied names right 43 to
   50, wrong 10 to 10, guesses right 127 to 120 (seven became applied names), wrong 23 to 23, questions 105 to 105.
   `tsc-rs --noEmit -p tsconfig.json` exit 0 and `bun run test src/meetings src/utils/meetings
   scripts/benchmarks/meetings` 1953 pass, 0 fail, at the tree of `e211a5b8fe`.

## Rejected

- **Apply the group's name to its other lines.** One wrong answer would rename a whole group with no trace of doubt,
  and the provider label of one meeting is right on only 11 of 17 answered lines.
- **A fixed confidence for a majority** (the first version gave 0.9 to any majority). A label with 11 of 17 answers
  for one person would read 90 %. The rule of succession reads 63 %, band `check`.
- **Learn voice samples from listening answers.** An answer says who speaks a line, not that the audio is one clean
  voice. The guard on voice samples stays; the owner enrols a voice with the confirmed `voices add` command.
- **Let an agent's relayed answers count as a person's.** The journal could not tell an agent's guess from a relayed
  answer afterwards. The person repeats the assignments once instead (decision 1).
- **Leave the source label to the repeated-label review alone.** That review shows a source label as an optional
  reading (65 % at most, no named range) only when verified hearings show another voice group on the same
  microphone, and it is off as soon as the record holds one assignment. On a blind replay of the meeting of
  2026-11-19 it left 624 of 732 lines without a name. It stays as it is for meetings with somebody remote.
- **The room label rule in every meeting.** With somebody remote, one stray line under a second room person's label
  would turn every line of the recording account into a guess of its owner, which is the case R18 exists for.
- **One candidate per person in the eligibility rule alone.** 624 of the 727 open candidate ranges of the five
  answered meetings listed one person twice (a name beside its roster account, a person beside the Guest account).
  Keying `speakersFor` by person and nothing else fixed the count and lost names, whichever spelling stood for the
  person: with the merge's name one meeting lost 20 guesses, with the first spelling another lost 369, because the
  answers and the voice names were compared with the candidates by spelling. Decision 9 maps those names first.
- **The people-book merges inside the attendance tallies.** The tallies already fold two names through the people
  directory. Adding the merges there changed no line and no range in a rehearsal; the duplicates came from the
  seats that the "several remote people" question reads.

## Consequences

- Answers that an agent wrote for a person do nothing until the person repeats them. One shell script with the same
  `decide` commands, run by the person, is enough.
- A finish still raises the count of open questions. Most of the added questions are consequential (a line with a
  commitment whose speaker is not sure), and the review asks those outside the question cap. The count is no
  measure of how sure the transcript is; the lines by disposition are.
- A line that several people speak is still one line with one name. The 54 open questions of one meeting that ask
  where the voices change inside a line are untouched.
- A hand-enrolled voice sample is still refused by both trust tiers. In a blind replay with the recording user's 75
  hand samples let into the guess tier, no line changed its name and 821 lines changed their percentage (right
  guesses at 80 % or more: 27 to 47; wrong ones: 1 to 8, all new ones in one meeting whose truth is in doubt). Whether
  an ear-named line may be a guess-only sample is the owner's decision.
- The voice backfill still learns only from answered questions and confirmations, not from assignments.
- A voice sample that a person enrols by hand (`voices add --confirmed`) gives the automatic mode nothing. It has no
  confirmed item and no learning receipt, so both library tiers refuse it (`item-not-confirmed`). A blind replay of
  eight meetings with 75 such samples of one person in the library gave the same numbers as without them: right 43,
  wrong 10, guesses right 95 and wrong 23, questions 104 (`finish.ts run` then `score`, labels `blind-plain` and
  `blind-enrolled`, on the Mac at `dd80368081`).

## Note, 2026-12-22 00:56: one rule for the declared order replaces decision 6

A recording made in a room, or one where only the call spoke enough, has tags of one side only. Decision 6 read such a
recording only when the seats said that nobody was remote, and `declaredOrder` read it a second time, only from the
microphone and only without one call tag. So four recordings of ten minutes or more were never listened to: two
with many call tags and at most two microphone tags, one with two call tags beside 819 microphone tags, and one with
too few tags.

`calibrateChannels` now has one rule, and the seats play no part in it. A side with 20 or more tagged passages must
hold 90 % of its sound on the channel that the source declares. When at least one side can be read and no readable
side disagrees, the declared order holds, with a reason that starts "declared channel order:". A readable side that
disagrees also stops the check of the loud windows, which cannot see that the channels are swapped. Two readable
sides decide by themselves, as before. `roomOnly` and `declaredOrder` are gone. A joined piece without an order of its
own goes through the same rule on its own stretch, and still counts as unverified.

On the saved energy of 69 distinct sounds (`order.ts` in the local folder `experiments/2026-12-22-p11/`, on the Mac):
the 47 known orders are the same, the recordings of ten minutes or more without a measured sound go from 4 to 1, and
the one left has 12 tags. Each of the eight recordings that gain an order stays unknown when its channels are swapped.
