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
- **Use the new comparison for every clock.** It would also measure tracks that have no clear piece today. That changes which
  track gives a voice sample in many recordings, so it needs a decision and a replay of its own.

## Consequences

- The clock file of a step has its own identity in the revision of our recording, so an open window reads again.
- The saved speech of our tracks is in the seconds of each file, so a new clock moves it and nothing is measured again.
- Everything else that has a wall time is still placed with one start: the readings of the call window, the pictures of
  the screen, the mute times and the attendance. After a hole they are late by its length.
- `scripts/benchmarks/meetings/clock-steps.ts` compares every minute of every recording with the source's sound.
