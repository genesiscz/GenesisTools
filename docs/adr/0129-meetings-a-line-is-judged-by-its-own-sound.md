---
status: Accepted
date: 2026-12-23 07:55
---

# A line is also judged by the sound of its own words

A person listened to a page of 100 lines on 2026-12-23 and said that many of them were "very long empty sections". They
were right about more than the page. A transcript line has a start and no end, so the engine let it last until the next
line starts. In 74 meetings 39 % of that time holds no words, and 9,946 of 38,895 lines carry more than three seconds of
it. The engine measured the level, chose the channel and picked the clip of a question over that silence, and over
anybody who coughed or answered in it.

The same page showed eight wrong names out of 40 that said 91 % on average. Most of them were a short sentence inside the
long talk of somebody else. The grouping of the voices hears windows of ten seconds, so such a sentence falls into the
long voice, and the line then takes its name and its percentage.

One of them did more harm than a wrong line. A person had named one line of 1.5 seconds by ear, correctly. The sound of
that line has a cosine of only 0.29 to the voice it was grouped into. The name went to the voice all the same, and so to
52 minutes of somebody else.

## Decision

1. **A line has a spoken part** (`spokenSpan`, `src/utils/transcribe/evidence.ts`): from its first word to its last one, by
   the speech segments of the source, with 0.2 seconds on each side. The energy, the channel, the played moment and the
   clip of a question read that part. The line's slot in the transcript does not change, and a source without segments
   has the slot as before.
2. **The voice model hears each line once more, alone** (`RecordingInputs.byOwnSound`): the first 10 seconds of its spoken
   part, from 1.5 seconds on. The cosine between that sound and the voice of its group is the line's *nearness*
   (`MainVoice.nearness`). The model is the one that made the groups, or nothing is compared.
3. **A line that is clearly nearer to another voice of the same track takes that voice's name as a guess**
   (`voiceByOwnSound`): the other voice speaks for 30 seconds or more, has a cosine of 0.5, and is nearer by 0.1.
4. **A line that sounds like one saved person, and not like its voice, takes that person as a guess of 85 %**
   (`savedLines`, `engine/identity/SavedLines.ts`): the mean of the person's three nearest samples is 0.65, it is nearer
   than the line's own voice by 0.05, and nearer than the next person by 0.1. Nobody is named on the side where they
   cannot be: the owner on the call, or a person whose seat is on the other side.
5. **A line under 0.4 is far from its voice** (`farLine`). It keeps the name as a guess of 60 % at most, it belongs to no
   group, and it gives no sample.
6. **A name that a person gave to a far line does not name its voice** (`provesItsVoice`). The line keeps the name. The
   voice does not take it, and the check of contradicted answers ([0098](0098-meetings-contradicted-answers-ask-once.md)) does
   not count it.
7. **The clip of a question about a voice is a line that sounds like the voice**, from a nearness of 0.6, before a longer
   one that does not.
8. **The vectors are kept beside the voices** (`evidence/line-voices.json`, `KeptLineVoices`), by the samples they were
   made from. They are anonymous, never a sample, and thrown away with the other caches when the sound changes.
9. **Nothing here confirms a name or teaches a voice.** A line's own sound only moves or lowers a guess.

A worked example with invented people. Alice talks for ten minutes, and Bob says "I can do that tomorrow" in the middle.
The grouping puts his sentence into her voice, so the line said `[Alice: 91 %]`. Its own sound has 0.31 to her voice and
0.74 to Bob's samples, so it says `[Bob: 85 %]`. Without a sample of Bob it says `[Alice: 60 %]`.

## Results

On the Mac, 2026-12-23, `scripts/benchmarks/meetings/diar/finish.ts run --arm global --kept-voices` on 48 meetings with
lines that people judged by ear. Blind: no decided line of the meeting and no sample from it. Before is commit
`cb0d526fe9`. "Spoken part and own sound" has decisions 1 to 4, and "all" has every decision, the voices that are taken
apart ([0130](0130-meetings-a-voice-of-two-people-is-taken-apart.md)), and the two new limits of
[0088](0088-meetings-words-witness-and-agreement.md) and [0090](0090-meetings-voices-at-a-shared-microphone.md).

378 lines of one person:

| | right | wrong | no name | guesses of 80 % or more that are right | Brier score |
| --- | --- | --- | --- | --- | --- |
| before | 327 | 35 | 16 | 170 of 187 | 0.113 |
| spoken part and own sound | 337 | 28 | 13 | 179 of 195 | 0.102 |
| all | 336 | 27 | 15 | 176 of 187 | 0.094 |

With the 61 lines of several people it is 337, 77 and 25 before, and 346, 72 and 21 after. The page of 2026-12-23 judged
74 of the 378 lines: 59 right and 11 wrong before, 62 and 8 after. Two of the 378 lines that were right
before are not any more, and eleven that were wrong or had no name are right.

- The limits were chosen on the same lines, so a new meeting will gain less. What does not depend on them is decision 1:
  the channel of a judged line was right on 272 lines before and on 282 with the spoken part.
- The nearness of 323 judged lines that show a percentage, and whether the name is right: under 0.4 on 6 of 18 lines, from
  0.4 to 0.6 on 39 of 55, and from 0.6 on 205 of 250. The lines of several people count here, and every one is wrong.
- Of the 26,995 lines with a nearness 772 moved to another voice (decision 3), and 2,750 are far from their voice
  (decision 5). Decision 4 named 83 lines in 22 meetings. Nobody has judged one of those 83. In a test of the rule alone
  on the judged lines, before voices were taken apart, it was right on 12 of 12.
- A run of a meeting of three hours needs the same time and memory as before when its vectors are kept (50 seconds, 5.2
  GB). The first run hears 2,300 lines and turns once, which adds 63 seconds. The file has 640 KB.

## Rejected

- **A line that sounds like another line that a person named in the same meeting.** The rule is right (20 of 20), and it
  adds nothing: such lines give samples, and decision 4 reads those already.
- **Two words cut from each side of a line, exact word times, a line without any voice**: measured earlier the same day,
  with no gain.
- **"Several people speak here" from the sound of a line.** The frozen rule was right on 19 of 60 lines.

## Consequences

- A line shorter than 1.5 seconds takes the sound after it, up to 1.5 seconds. Its nearness says less.
- The question about a voice has a clip again on transcripts without line ends, so the engine also asks for the first
  sample of a person as [0125](0125-meetings-witnesses-name-and-teach.md) describes. The blind run has 88
  questions in 48 meetings and had 74, and 9 of the 14 new ones are of this kind. A person is asked about until one answer
  gives a sample.

## A short line that borrows sound says nothing (2026-12-23 22:54)

Decision 2 hears a line under 1.5 seconds together with the sound after it. When another voice speaks in that sound, the
line's own sound now decides nothing (`RecordingObservations.spokenVoice`): the line keeps the name and the percentage of
its voice. This takes 2,766 of the 26,995 lines out of decisions 3 to 7.

The blind run was measured again at `af9b59383e`, on the same 48 meetings: 336 right, 27 wrong and 15 without a name, 176
of 186 guesses of 80 % or more are right, and the Brier score is 0.092. Without this rule, at `08dadb5eab`, it was 337, 26
and 15. One short line with a name of 74 % has a wrong name of 38 % now. The run asks 85 questions.
