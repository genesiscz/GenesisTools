---
status: Accepted
date: 2026-12-22
---

# Two witnesses name each whole voice, and only a voice they do not agree on asks, once

The automatic mode grouped the voices of a recording well and still asked 62 questions about five meetings, each about
one line. The words of a meeting name most of its voices ("Bob, can you take this?" and the next voice answers), and
nothing read them. The owner wants an engine with sure hits and few questions, and accepts a visible guess with a
percentage.

## Decision

1. **Two witnesses, one name for the whole voice.** The sound names a voice by its prints, or by the person the call
   showed speaking on its lines (`src/meetings/lib/engine/identity/CallGroupNames.ts`: at least 5 lines and 70 % of the
   shown lines). The words name it by local rules (`src/meetings/lib/engine/words/rules.ts`). `joinWitnesses`
   (`words/agreement.ts`) gives each voice a state: `agreed`, `voice-only`, `words-only`, `conflict` or `neither`.
   Neither witness names a line.
2. **A witness counts once.** A voice is `agreed` only when the words have a reason of their own: a call that is
   answered, a verb form, the word profile. The owner's microphone is no such reason, because the sound used it. One
   exception: the owner's voice that matches the owner's samples at the owner's microphone needs no words.
3. **The word profile** (`words/profile.ts`) compares how often a person says about 150 small Czech words. It is
   counted from the confirmed lines of other meetings, needs 40 of them, and the meeting's own mean is subtracted, or
   it would learn the topic. A guess never counts. Neither does a line that a threshold confirmed in bulk, the meeting
   itself, or another recording of the same time. The counts are a cache (`meetings-cache/word-profiles.json`) with
   the revision of their sources. They never enter the voice library.
4. **The people** are the seats, else who attended, else the people of the project, else the calendar entry: the first
   source that names somebody besides the owner. This Mac's own speech output is no person. With nobody on the list
   the voices show as `[Person 1]`, `[Person 2]`. That name is display only (`shownAs`): the range has no speaker, so
   nobody can confirm a person who does not exist.
5. **One question for a whole voice.** `agreed` asks nothing. A voice that samples of its own side or the answers of
   this meeting name for sure asks nothing either, unless the words name somebody else. Any other voice asks once, with
   both candidates first, the longest clean line to hear and what each witness says. The answer names every line that
   holds this voice alone (since [0116](0116-meetings-an-answer-names-what-was-played.md): the lines that its clip
   plays, and the others take the name as a guess). A voice with less than 60 seconds of speech asks nothing. A line without a voice
   asks only when a decision or a task depends on it.
6. **The model is the second layer.** With `words.witness` at `model`, the door of ADR 0099 is asked once, after the
   rules, about the open voices alone. A refusal becomes a note, and the result of the rules stands. A preview never
   asks a model.
7. **A guess stays a guess.** Nothing here applies a name, teaches a voice or changes a confirmed line. The evidence of
   each guess keeps the state, both witnesses, the rules and up to three line numbers. `evidence --raw`, the service's
   transcript answer and the REPL's `lines()` give the same list of voices (`words/report.ts`).
8. **At a microphone without seats the sound speaks first** ([0090](0090-meetings-voices-at-a-shared-microphone.md)).
   The only voice there is the owner, and so is the one that matches the owner's samples among several. Neither asks.
   Any other voice there is never the owner, whatever the words or a model say. It can also belong to somebody who is
   not on the list, because the list says who joined the call and not who sat in the room. So a verb form or a way of
   talking only rules a person out there, and only a call that the voice answers can name it.
9. **A line keeps one entry.** When a voice gets another name, or loses its name, in a later run, the entry of each
   line and the open question about the voice change in place and keep their ids.
10. **Only `automatic`.** The identity part `whole-voice` turns this on. `three-pass` keeps `group-voice`, because an
   agent judges the speakers there.
11. **A question about single lines closes when the voice of its lines answers it.** Records from before this decision
   hold such questions, and nothing closed them. A run closes one when each of its lines has a decided name, or belongs
   to a voice that has a name for sure or its own question, or when fewer than two people are left to choose from. A
   question that somebody wrote stays open in three cases: only one person is left, the voice is too short to ask, or
   several people speak on the line. Then no other question asks it. A closed question keeps
   `retired: "voice-decides"`, and a later run that no longer finds the reason opens it again.
12. **The question tells what the transcript calls the voice.** Two witnesses name nobody, and the source still writes one
   name on at least 80 % of the lines that it names, and on half of all lines of the voice: the question says so and
   offers that person first.
13. **The source's name is a witness of last resort** (`identity/witnesses/transcript.ts`). A voice that no print, no
    display and no saved voice names takes the name that the source wrote on its lines, as a guess, when all of this
    holds: 5 lines or more; 80 % of its lines that hold any name; half of all its lines; and 70 % of all lines on which
    the source writes that name belong to this one voice. The last condition is the strong one: a source that gives one
    name to two voices is wrong about one of them. The owner's name never counts, because a source writes it on every
    line it takes for the owner's microphone. The voice still asks its question, with this name first. At a microphone
    without seats a voice that is not the owner's now keeps such a name, and the name of a saved voice.

## Numbers

Seven meetings, replayed blind (`scripts/benchmarks/meetings/diar/finish.ts run --arm global`: no confirmed line of the
meeting, no voice sample from it) on commit `5ee15e36c2`, and scored on 2026-12-22 with
`scripts/benchmarks/meetings/words/agreement.ts`. Before is the run `fin-blind` on commit `bc13cde105`. Each cell of a
truth is right / wrong / blank. Ear truth is what a person heard. Record truth is the names in the stored transcript,
and some of those are wrong themselves, so the two are never added.

| Meeting | Questions | Voices agreed / one witness / conflict / nobody | Ear truth before | Ear truth now | Record truth before | Record truth now |
|---|---|---|---|---|---|---|
| 11 November | 10 to 5 | 2 / 4 / 0 / 0 | 2/0/0 | 2/0/0 | 4/2/32 | 20/7/11 |
| 12 November | 15 to 3 | 3 / 1 / 0 / 0 | 20/1/15 | 32/2/2 | 30/1/38 | 57/11/1 |
| 18 November | 11 to 2 | 3 / 0 / 0 / 0 | none | none | 5/1/3 | 7/1/1 |
| 23 November | 11 to 5 | 3 / 1 / 1 / 0 | 29/0/1 | 29/0/1 | 49/10/37 | 79/7/10 |
| 24 November | 15 to 5 | 3 / 2 / 0 / 1 | 11/0/16 | 25/0/2 | 32/7/110 | 103/19/27 |
| **These five** | **62 to 20** | 14 / 8 / 1 / 1 | 62/1/32 | 88/2/5 | 120/21/220 | 266/45/50 |
| 10 November | 12 to 2 | 1 / 1 / 0 / 1 | none | none | 5/4/1 | 5/4/1 |
| 19 November | 18 to 3 | 1 / 2 / 0 / 0 | 25/1/0 | 23/3/0 | 25/1/0 | 23/3/0 |
| **All seven** | **92 to 25** | 16 / 11 / 1 / 2 | 87/2/32 | 111/5/5 | 150/26/221 | 294/52/51 |

- Ear truth of the people who are not the owner: 50/2/25 before, 68/5/4 now.
- Ear truth by state: `agreed` 48/1/1 (98 % of the shown names), `voice-only` 13/0/0, `words-only` 18/3/0. No ear line
  lies in a `conflict`. Lines without a voice: 32/1/2.
- Of the 25 questions, 14 are about a whole voice and 11 about a line without a voice in which somebody takes on work.
- Two of the three wrong `words-only` lines are one voice that the grouping cut from another one. The verb forms alone
  named it, at 65 %, and it asks.
- The limit of 60 seconds: the shortest voice that asked had 71 seconds of speech and 25 lines. The only voice under a
  minute had 43 seconds, and an answer about it would name six lines.
- After this run two numbers changed: the words alone claim at most 85 % (18 of 21 ear lines), not 100 %, and the limit
  went from 30 to 60 seconds. Neither moves a name or a question of these meetings.
- On 2026-12-22 the weight of an answered call went from 0.6 to 0.8. Until then the search counted some answers twice,
  depending on which of the two voices speaks more, and the weight was fitted with that error. Counted once at 0.6, one
  room voice of a meeting lost its right name (13 of 296 judged lines). At 0.8 the 35 fitting meetings give 25 right and
  5 wrong voices (25 and 6 with the error), the five test meetings do not change, and the 13 lines are back. From 0.85
  on a voice of the test meetings gets a wrong name.

Without seats, on six recordings (`experiments/2026-12-22-p11/lead` of the meetings benchmarks: three that never had
seats, three benchmark meetings with their seats taken away, all from saved voice groups, folder `seatless-2026-12-22`). Joined without rule 8, the
owner's own voice asked who it is in 5 of 6, and the unnamed voice next to it asked twice. With the rule: no question
about the owner, one for each other voice, 18 questions to 14. A verb form or a way of talking as a reason for a name
gave 20 right and 15 wrong ear lines of other people, 13 of the wrong ones in one meeting where the list held a single
other person. Without it: 8 right, 2 wrong, 25 open. Of 32 ear lines of other people at the microphone 1 shows the
owner, as before.

The model layer was scored on five meetings with blind answers a model had given before (18 of 23 voices with text
agreed, 83 right and 3 wrong on ear truth, 6 questions, against 16, 72 and 3, and 8 for the rules with the profile). The
confidence of the sound was fixed at 0.8 there, so these numbers compare the layers and not the product.

The source's name of a whole voice was compared on 26 meetings on 2026-12-22 (evening): with the last condition of rule 13
it was right for 17 of 17 voices, 12 of them named by ear and 5 by a sure match of the sound. Under 70 % it was right for 2
of 6. A person then judged 16 clear lines of voices that showed a number, on which the source had a name: the name was
right on 15.

The display of the call was compared with the known speakers of the call voices of seven meetings: 8 of 8 voices right
from 70 % of the shown lines, and one wrong under it.

## Rejected

- Names for single lines from the words: a line rarely holds a reason, and the grouping already joins the lines.
- The call's display as a third witness that agrees with the prints without the words. It would remove more questions,
  but the owner asked for a reason of the words in every `agreed` voice.
- Profiles only from answers a person gave: no person of the store has 40 such lines yet, so the profile would name
  nobody. Lines an agent confirmed count as confirmed, as they do in the transcript.
- A stored speaker named "Person 1": an answer or a sample could then belong to nobody.

## Consequences

- The profile grows with each answered voice, because one answer confirms all its lines.
- The verb rules know Czech and Slovak, and the profile knows Czech words. In another language the words are silent
  and the sound decides alone.
- Two people with one voice, or a voice cut in two by the grouping, still get one name for each group. The question
  about the voice cannot repair that.

## The words alone (2026-12-23 08:05)

`WORDS_MOST` was 0.85, from 18 right lines of 21. A page of 2026-12-23 judged three more lines of such voices, and all
three were wrong, so it is 18 of 24. The store has 22 voices that only the words name, and 12 of them were at 80 % or more.
**The words alone now say 75 % at the most.** Their voice asks its question as
before (decision 5), and an answer or a sample takes the place of the guess.
