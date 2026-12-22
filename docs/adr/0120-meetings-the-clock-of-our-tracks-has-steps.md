---
status: Accepted
date: 2026-12-22 20:36
---

# The clock of our own tracks has a step where the source stopped and went on

Our recorder keeps the microphone and the call beside the transcript of another source, and one number per track placed
them on the transcript. In one recording our tracks played 15.7 seconds too late from minute 5 on, and playback
prefers our microphone. Our recorder also had a gap of 34.8 seconds there, so the gap looked like the cause.

It is not. The source ended the meeting at second 256 and went on 15.8 seconds later, and it says so in its own live
file: the wall time and the recording time of its lines differ by 15.77 seconds more in the second segment. Its sound and
its transcript close that hole. Our recorder saw the end, stopped ten seconds later and started again, and every stamp
that it wrote is right.

## Decision

1. **The clock keeps a correction for each side of a hole**, in the list `later` that joined recordings already have.
   Such an entry also has `lostFrom`: our sound from `lostFrom` to `from` has no place on the transcript, because the
   source recorded nothing then. Both are wall times and can lie in the middle of a file.
2. **A clock without a hole stays as it was, byte for byte.** The old measurement makes it, and nothing marks it.
3. **A hole is found by its effect on the end.** It moves every later piece, so the first and the last clear piece show
   whether there is one, and halving finds it. That costs about 2 seconds of processor time for a recording of an hour.
4. **The search compares how eight bands of the sound change**, not how loud it is.
5. **A minute without a clear match takes the correction of its own capture.** When no minute of a capture is clear and
   the sound before it belongs to another capture, that capture has no place.
6. **Where our track has no place, the source's own sound plays.** A play from a time skips it.
7. **Seconds that fit both sides equally well are left out**: silence, and up to three seconds of speech on each side.
8. **Old recordings are repaired on request**: `meetings audio clock` compares, and `--apply` saves the clocks with a hole
   after a backup.

A worked example with invented people. Alice's call app ends the meeting after 4 minutes, and Bob starts it again 15
seconds later. The transcript goes on at 4:00. At 7:00 of the transcript Bob asks a question. Before, the play button
played our microphone at 7:00 after the start, which is 15 seconds before the question. Now it plays the question.

## Results

On the Mac, on a copy of the owner's store. 69 of the 101 meetings have tracks of ours and the sound of a source. They are
47 different recordings with 6,856 minutes of tracks. Each minute was looked for in the source's sound by itself.

- **One recording of 47 has a step.** Nine have gaps in our own capture, and eight of these have no step. A gap of ours
  alone never moved the clock.
- **That recording:** the largest error went from 15.92 to 0.03 seconds. 495 transcript lines played our microphone at
  the wrong seconds. The step is 15.73 seconds by the sound and 15.77 by the source's live file.
- **The other 46:** no step was found in any of them. Five saved clocks were measured again, and all five have the same bytes.
- **The search:** 4,698 minutes had a clear match and none was at a wrong place. The rest is silence, a muted track or our
  recorder after the end of the call.
- **Who heard the wrong seconds:** nobody whose answer counts. No voice sample and no line that a person judged by ear is
  of that recording, and the listening pages are cut from the source's sound.
- **What stays over 0.5 seconds:** one track in each of 8 recordings, by 0.56 to 0.82 seconds in seven and by 2.21 in one.
  The old measurement finds no clear piece of that track, so it stays on its stamps. It is the call track in seven of the
  eight, and playback takes the call from the source first.

## Rejected

- **Repair the recorder.** Its stamps are right.
- **A new list `steps` beside `later`.** An older build would ignore it and play every second after the hole at the wrong
  place. It reads `later` and is wrong only inside the file that the hole cuts.
- **Read the hole from the source's live file.** It is exact and it needs no sound, but only one source has it, and only while
  its files are on this Mac. It is the second witness for the results above.
- **Compare the loudness over a longer time.** The loudness finds a minute only when nothing else in reach rises and
  falls alike: in this recording 1 of 12 pieces was clear.
- **Use the new comparison for every clock** (now decided, see the addition). It would also measure tracks that have no clear piece today. That changes which
  track gives a voice sample in many recordings, so it needs a decision and a replay of its own.

## Consequences

- The clock file of a step has its own identity in the revision of our recording, so an open window reads again.
- The saved speech of our tracks is in the seconds of each file, so a new clock moves it and nothing is measured again.
- Everything else that has a wall time was still placed with one start: the readings of the call window, the pictures of
  the screen, the mute times and the attendance. The addition below ends that.
- `scripts/benchmarks/meetings/clock-steps.ts` compares every minute of every recording with the source's sound.

## Addition, 2026-12-22 23:30: every time follows the clock, and the comparison places every track

### Decision

1. **`LineClock` turns a wall time of our recorder into a second of the lines, and back.** It reads the steps from the
   clock file of the meeting's folder. Every reader of a wall time calls it, and no reader subtracts a start by itself.
2. **A hole counts by its own length.** Each track also has a delay of its sound of 0.1 to 0.7 seconds. A picture has no
   such delay, so the difference of the corrections before and after the step moves it, never the whole correction.
3. **What happened inside a hole is on no line.** A picture from there is no evidence about a line, and a reading of the
   call window counts from where the lines go on. A list of pictures still shows it, at the second where the hole is.
4. **The comparison of the sound places every track.** The loudness is still measured first. Its number stays when both
   agree within 0.1 seconds, so a clock that is measured again keeps its bytes. A track that the comparison finds nowhere
   stays where it is.
5. **The recordings of a joined meeting are compared one by one**, each with its own source sound.
6. **The clock is measured once, when the voices of a meeting are first compared, and again only by
   `meetings audio clock`.** No read measures. The result is in `evidence/sound-clock.json`.
7. **A replaced clock stays in the file, in `earlier`, with the ids of the voice samples that it cut.** A sample names its
   seconds on the transcript, so only that clock finds the sound that a person heard. An older build ignores the list.
8. **Stays that a platform gave move with a hole** when its clock is applied. Stays that a person set are seconds of the
   lines already.

### Results

On the Mac, on a copy of the owner's store, 47 recordings with 92 tracks that have at least one clear minute.

| | before | after |
|---|---|---|
| largest error of a track | 15.92 s, without the step 2.21 s | 0.31 s |
| tracks that a new measurement leaves 0.3 s or more beside | 17 | 1 |
| recordings where lines play our microphone over 0.5 s beside | 10, with 5,480 lines | 0 |

- **One track stays 0.31 seconds beside.** Our recorder ran for 11 hours there, and 18 of 681 minutes of the call track
  are clear. The search tries at most 16 minutes and finds none of them, so the track stays.
- **One microphone was at a wrong place although the loudness called it clear**, by 0.56 seconds. The comparison moves it.
- **Pictures:** 285 of 314 in the recording with the step move by 15.73 seconds, and none of the other 45,703 moves.
- **Reads:** `meetings sources`, the list of pictures and the screen text of a time range gave the same bytes for all 101
  meetings, with the old and the new code on the same clocks.
  `meetings sources` took 71 and 84 ms before, 72 and 78 ms after (median, two runs each, beside other work).
- **Names:** a blind replay of the five recordings that have lines judged by ear and tracks that move. All 4,414 lines show the
  same name, and the questions are the same. The reason is that the engine hears the source's sound, never our tracks.

| recording | judged by ear | right before / after, guesses included | wrong before / after | lines that differ |
|---|---|---|---|---|
| 19 November | 26 | 23 / 23 | 3 / 3 | 0 of 732 |
| 24 November (joined) | 27 | 27 / 27 | 0 / 0 | 0 of 1,303 |
| 4 December | 17 | 16 / 16 | 0 / 0 | 0 of 1,064 |
| 14 December | 4 | 3 / 3 | 1 / 1 | 0 of 548 |
| 16 December | 2 | 2 / 2 | 0 / 0 | 0 of 767 |

### Rejected

- **Give the pictures the correction of the sound too.** It is mostly the delay of our tracks. In four recordings both
  tracks are 0.8 to 2 seconds off together, so there the source's own start is late. See the next point.
- **Move the pictures and the call readings when both tracks are late together** (decided 2026-12-23 00:21). Over the store the
  microphone is 0.04 to 0.76 seconds off in 31 of 34 recordings that got a new clock, and 1.0, 1.3 and 2.0 seconds in three. So a
  picture lies at most 1.7 seconds beside its line, in one recording. None of the three has readings of the call window by our
  recorder, and such a window shows a speaker up to two seconds late anyway. A second correction for wall times would be one more
  number that can be wrong, for nothing that a line shows.
- **Write the seconds of the file into each voice sample.** An older build refuses the whole voice library when a sample
  has a field that it does not know.
- **Use the time of the confirmation to choose the clock of a sample.** A sample that is made later from an old answer has
  the time of the answer.
