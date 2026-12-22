---
status: Accepted
date: 2026-12-22 20:46
---

# The percentage of a line counts how its voice speaks there, and a name of the source is one witness

A name shows as a guess with a percentage, and the reader trusts that number. On lines that a person judged by ear, the
guesses between 80 and 89 % were right on 68 %. The number came from the voice as a whole and lost what the engine knows
about the line: a second voice, and a voice that speaks for half a second.

A second kind of line had no number at all. The recorder and the meeting app write the owner's name on every line that
they take for the microphone, and such a name was shown as a fact, also where the engine heard somebody else.

## Decision

1. **One function turns the voice's confidence into the line's** (`mainVoiceConfidence`,
   `src/meetings/lib/engine/identity/MainVoice.ts`): `voice * share^1.4 * (1 - e^(-seconds / 0.65))`, and the factor of
   the channel for a line whose channel had to be chosen
   ([0093](0093-meetings-recorder-words-choose-a-channel-and-cut-a-line.md)). `share` is the part of the line's speech
   that the voice speaks, and `seconds` is how long. The number only falls with less share and with less time. It takes
   the place of `(1 + share) / 2` of [0091](0091-meetings-main-voice-guess-and-ear-truth.md).
2. **It holds for every line that takes the name of its voice**: a member of the voice's group, a line with a main voice,
   a part of a cut and a line at a shared microphone.
3. **It changes no name.** `evidence.voiceConfidence` keeps the number of the voice, so a report about the voice, its
   question and its band read what they read before.
4. **A name that the source wrote is one witness** (`sourceDoubts`,
   `src/meetings/lib/engine/evidence/SourceNames.ts`). When the engine has read the voices of the meeting:
   - `other-voice`: the voice of the line is somebody else's. The line shows that person as a guess.
   - `weak-voice`: several people use the microphone, the voice agrees, and its number for the line is under
     `applyAbove`. The name shows as a guess with that number.
   - `no-voice`: several people use the microphone, and the voice of the line is unknown. The name shows as a guess with
     50 %, as an unclear voice does ([0090](0090-meetings-voices-at-a-shared-microphone.md)).
   - In every other case the name stays plain: the voice agrees, or one person sits there and nothing speaks against it.
5. **Several people use a microphone** when the seats say so. Without seats it takes two voices of 30 seconds or more.
   The microphone rule names all of them after the owner, and that is the source's own witness a second time. So only
   the voice nearest to the owner's saved samples counts as agreement there, and nothing is doubted that way when no
   voice is near them.
6. **A person's word is never doubted**: a confirmed or assigned line, a label that a person named, and a line that an
   agent stated keep their name. A meeting that no engine run has read keeps the names of its source.
7. **The guess is an open range of the record** (`evidence.sourceDoubt`), so the window, the export, the summary and Undo
   read it from the one place that writes names (`correctTranscript`). A later run that does not find the doubt sets it
   aside (`evidence.retired: "source-name"`), and one that finds it again reopens the same range.

A worked example with invented people. Alice records at a table with Bob. The app calls every line of the table "Alice".
Bob's voice speaks one of them, so it shows `[Bob: 80 %]`. Alice says "yes" for 0.3 seconds, and her line shows
`[Alice: 36 %]`. She then speaks for five seconds, and her name is plain.

## Results

On the Mac, eight meetings, blind records, the ear truth of 2026-12-22 (one answer or several per line; a line of several
people is right only when it shows them all). "Before" is `3b42423e75`. Both sides use the voices that one earlier replay
detected, and the rest of the finish is the real one. The code before gives the same name and number on every line as that
replay.

| Shown | before: lines | right | after: lines | shown | right |
| --- | --- | --- | --- | --- | --- |
| 20-29 % | 0 | | 1 | 29 % | 1 of 1 |
| 30-39 % | 0 | | 8 | 35 % | 50 % |
| 40-49 % | 0 | | 8 | 44 % | 25 % |
| 50-59 % | 11 | 55 % | 22 | 55 % | 68 % |
| 60-69 % | 18 | 78 % | 34 | 64 % | 65 % |
| 70-79 % | 28 | 79 % | 25 | 75 % | 84 % |
| 80-89 % | 40 | 68 % | 40 | 85 % | 83 % |
| 90-99 % | 99 | 88 % | 63 | 95 % | 95 % |

The two numbers of rule 1 were chosen on these lines, so the honest test leaves one meeting out, fits on the others and
reads the meeting that was left out (194 guesses, seven meetings; the eighth has no judged guess):

| Shown | lines | shown | right |
| --- | --- | --- | --- |
| 20-29 % | 3 | 26 % | 67 % |
| 30-39 % | 10 | 34 % | 40 % |
| 40-49 % | 9 | 46 % | 56 % |
| 50-59 % | 21 | 55 % | **81 %** |
| 60-69 % | 23 | 64 % | 61 % |
| 70-79 % | 28 | 75 % | 82 % |
| 80-89 % | 37 | 85 % | 78 % |
| 90-99 % | 63 | 95 % | 97 % |

- The log loss falls from 0.505 to 0.448 and the Brier score from 0.160 to 0.147. On the lines that were picked at random
  the log loss falls from 0.431 to 0.412. The share alone gives 0.476 on all lines and 0.405 on the random ones, so the
  seconds help most on the lines that were picked for a doubt.
- The fit without one meeting gives 1.0 to 1.8 for the power and 0.60 to 0.75 for the seconds.
- Per meeting that was left out, shown before, shown after, right: 93, 82, 50 % (2 lines); 84, 74, 71 % (21); 90, 77, 83 %
  (48); 82, 74, 82 % (28); 87, 80, 83 % (36); 77, 70, 91 % (33); 84, 78, 62 % (26).
- **The aim of 7 points is missed between 50 and 59 %**: 81 % are right there. The number is too modest, never too proud.
  The voices of one meeting have a low number of their own and are right on 91 %. On the 114 random lines alone the shown
  and the right numbers are 55 and 83 % (12 lines), 65 and 62 % (16), 74 and 89 % (18), 85 and 72 % (18), 95 and 100 %
  (40). Three of these five miss the aim. A band of 18 lines moves by 5.6 points for each line.
- **The names of the source.** The voice names somebody else on 144 judged lines: the source is right on 3 of them and the
  voice on 119. Where the voice agrees with 0.7 or more, the source is right on 78 of 87, and under that on 3 of 8. At a
  shared microphone without a known voice it is right on 1 of 5.
- In the eight blind meetings (8,167 lines) rule 4 changes 116 lines of seven: 47 show another person, 22 the same name
  because the voice is weak, and 47 the same name because no voice is known. Five of the 116 were judged: four were wrong
  as plain names and one was right. Of the plain names of the source, 14 of 21 were right before and 13 of 16 after.
- The open questions stay the same in seven meetings, and one meeting gets one more (1 to 2).
- **Finished meetings.** Three of the eight with their real records, read again with this change: none of the 1,207 lines
  that a person or an agent had named changes.
- **A blind replay of the two shortest meetings** (`scripts/benchmarks/meetings/diar/finish.ts run --library cold --record
  blind --arm global`, with new hearings) gives the same name and number on all 1,260 lines as the table above. Against
  the code before, 6 lines get another name and 49 plain names become a guess of the same name, all from rule 4.

What these numbers do not cover: 194 lines are few, and 80 of them were picked because something looked doubtful. Only
eight judged lines at a microphone have an agreeing voice under 0.7. Meetings in other
languages, and a recorder that is not on a Mac, were not measured.

## Rejected

- **The seconds of the second voice and of the overlap** as facts of their own. They did not help a meeting that was left
  out, because the share already holds them.
- **An extra factor for a line without a clean voice.** Six such lines were judged and three are right. They are the
  lines whose channel the recorder's words chose, and the sound had one voice in each. A factor changes the log loss from
  0.4479 to 0.4475 and makes the random lines worse.
- **Raising the number of the voice itself.** Half of the missing certainty (`1 - 0.5 * (1 - voice)`) lowers the log loss
  to 0.425. It rests on 11 voices, of which 10 are right where the number claims 8.3, so chance explains it. It would also
  raise the one voice that is wrong. It does not repair the lines between 50 and 59 %.
- **Leaving the source's name plain with a mark.** A mark says that nobody confirmed the name. It does not say that the
  engine heard somebody else.
