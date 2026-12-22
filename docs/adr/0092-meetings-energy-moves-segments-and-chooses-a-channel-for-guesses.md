---
status: Accepted
date: 2026-12-22 01:45
---

# The energy of the sound moves the recorder's segments back, and it chooses a channel for a guess only

A line gets its channel from two witnesses: the recorder's own segments (each one is on the microphone or on the call)
and the energy of the two channels in the sound. When they disagree, `channelFor` answers `mixed`, no voice is heard on
the line, and the line stays blank. On seven benchmark meetings that was 997 of 7,103 lines.

There were two causes. In one recording the segments ran 50 seconds early for 13 minutes and 14 seconds early for the
next 45, so nearly every line was compared with the wrong moment. In the others the clocks are right, and short lines
lie on the edge of a segment.

## Decision

1. **Where the segments are read, a stretch that runs off the clock of the sound is moved back**
   (`src/utils/meetings/segment-clock.ts`, called by `OpenedMeeting`). The offset is the one at which the segments agree
   best with the energy, in windows of 10 minutes, up to 60 seconds. The saved evidence of the source is not rewritten.
2. **An offset may belong to one channel.** In two recordings only the microphone's segments ran early. One offset for
   both channels would have moved good segments of the call.
3. **Only a certain offset moves anything**: at least 2 seconds and 20 segments, an agreement of 80 % after the move
   and 10 points more than before, and a clear lead over every other offset. Between two stretches the clock slides.
   There the check gives no answer and moves nothing. A recording without a certain offset keeps the same array.
4. **When the two witnesses still disagree, a line whose sound is 80 % on one channel is heard there, for a guess**
   (`energySideFor`). `channelFor` and its strong channel do not change.
5. **These hearings stand apart** (`RecordingReport.energyHearings`, `Hearing.channel: "energy"`). Samples, the support
   of an applied name, the votes for a voice and the opposite channel read `hearings`, so none of them can see a line
   that the energy chose. The hearing has no window to cut a sample from.
6. **Its main voice lends a name as in [0091](0091-meetings-main-voice-guess-and-ear-truth.md)**, always for review, with
   `evidence.chosenBy: "energy"` beside `evidence.mainVoice`. The energy excludes nobody: who can have spoken the line
   is still decided for a line without a certain channel, so a muted account is no reason to leave its owner out. The
   certainty is multiplied by 0.92, because the energy chose the right channel for 74 of 80 such guesses (result 4).
   The name of a whole voice ([0088](0088-meetings-words-witness-and-agreement.md)) reaches the line in the same way.
7. **At a microphone that several people share ([0090](0090-meetings-voices-at-a-shared-microphone.md)) such a hearing
   can only take the owner's name away.** When another voice speaks most of the line, the owner's name goes, and an
   answer about that voice lends its name as a guess. When it is the owner's voice, the line stays as unclear as it was.
   The line never counts for a lasting voice and is never part of the question.

## Results

The scripts and saved results are in the local folder `experiments/2026-12-22-p12/` of the meetings benchmarks. All on
the Mac. Results 1 and 2 are at `4123f48c6c`; 3 to 5 ran on the code of the commit that adds this file.

1. **The clock check on 81 recordings with saved energy** (`align2.ts`). 69 keep the same array. The 12 others are
   copies of 4 recordings. The recorder writes the words of each channel down by itself, and the check never reads
   them, so they are the judge: of 1,365 stretches of five minutes, 41 were more than 8 seconds off and are right now,
   none is worse, and 3 are still off. The limits were chosen on these same recordings.
2. **Lines without a channel** on the seven meetings (`count.ts`): 997 before, 850 after. The whole gain is in the one
   recording with the offset. No line changed from one channel to the other.
3. **Is the energy right where the two disagree?** (`textside.ts`) The judge is again the words: a line was spoken on
   the channel whose segments hold its words. That judge agrees with ear truth on 106 of 109 lines and with record truth
   on 208 of 214. On blank lines the energy is right on 149 and wrong on 9, and the words are unclear on 64.
4. **Three engine runs, each finished twice on one sound pass, without and with the hearings of decision 5** (`gain.ts`).
   185 lines are heard, 104 of them get a new guess, and the blank lines without a channel fall from 456 to 353. Truth
   exists for 3 of the new guesses, 1 by ear and 2 by record, and all 3 are right. The channel of the guess is right on
   74 and wrong on 6 by the words of result 3.
5. **Nothing certain moves.** None of the 668 applied names of these runs changed. Wrong names on ear truth stay at 2.

## Rejected

- **Let `channelFor` trust the energy.** A certain channel gives samples, applied names and the exclusion of muted
  people. The energy is wrong on about 1 line in 18 here, which is too much for each of these.
- **One flag on the ordinary hearing list.** Every reader would have to know the flag, and the one that forgets it
  teaches a voice from a doubtful line.
- **The energy with the echo taken out.** It leaves out more of the lines and is not better: on truth lines that have a
  channel it is right on 295 and wrong on 4, the raw energy on 325 and 4.
- **The platform's speaking indicator as judge.** It never names the owner of the recording. On lines that are clearly
  the owner's it names somebody else whenever it names anybody.

## Consequences

- A guess can replace a question about its line, so another question of the meeting takes that place in the budget.
- A recording with an unknown channel layout is not checked, and a slide between two offsets is not corrected.
- The words of the segments are a better judge of the channel than their times. The engine does not read them for that.
