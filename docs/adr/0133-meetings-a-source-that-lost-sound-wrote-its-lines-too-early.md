---
status: Accepted
date: 2026-12-26 04:38
---

# Lines that a source wrote on the clock of a short sound file go back to when they were said

A meeting app writes one sound file with two channels and makes its final lines from that file. In one recording of 112
minutes it lost 19 minutes of the microphone. The owner dictated with the same app in minute 9, and the loss begins there, so
the dictation is the likely cause. The app filled the end of the channel with zeros. All lines of the microphone after
that have the time of the short channel, 1,155 seconds too early, between lines of the call that were said 19 minutes
before them. The report on the sources said that the words and the sound are whole.

Then the last 19 minutes of the live lines looked new, because they start after the last final line. They were added a
second time, 67 lines under the name "Me".

[0120](0120-meetings-the-clock-of-our-tracks-has-steps.md) repairs the clock of our own tracks and takes the source as
right. Here the source is wrong. Two witnesses say so: its own live lines, which have the time of the recording for each
channel, and our own microphone.

## Decision

1. **A final line moves to where its words stand in one channel's live words**, when the lines of a stretch agree
   (`placeLines`, `src/utils/transcribe/line-places.ts`). At least 20 lines of one channel must stand at one distance
   of more than 60 seconds, within 5 seconds, and nine of ten sure lines of the stretch must be among them. The move is a whole
   number of seconds.
2. **A line moves only later.** Lost sound makes a clock run early, never late, and the distance only grows.
3. **A line of a few words moves when its words fit there better than at its own time.** A line that fits nowhere stays.
4. **The transcript is in the order of its times again.** Nothing else is sorted: without such a stretch the lines are
   the same array.
5. **A live line that the final text holds is not added at the end** (`standingLines`). At least three lines must stand
   there at one distance, because people repeat themselves.
6. **The items and the lines move together.** An item names its lines by a time and a line number, and both change, also
   for a line that keeps its time. So the record's own copy keeps the old times (`SourceMeeting.heldLineShifts`) until
   `repairLines` moves the copy, the items, the assignments, the decision journal and the answers in one change, after a
   backup of the folder. A finish does it first, before it names a line. `meetings audio lines <meeting> --apply` does only this.
7. **A decision stays on its words.** A range that named lines which now stand apart becomes one item for each line. An
   answer on the second copy of a line goes to the final line. A guess there goes away.
8. **The sound moves with the lines.** The record gets a new file with the rest of the channel at the time of the
   recording and silence where the sound is lost (`PreservedSourceAudio.placed`). The source's file stays beside it. So every
   reader of the sound has one clock, and none needs to know about the loss.
9. **The report on the sources says it**: how many lines stood too early, and from when to when a side has no sound.
   Without a move, a side that is filled with zeros for a minute or more counts as missing when the live lines have 20 words a
   minute of it there.

A worked example with invented people. Alex dictates a note for three minutes in the middle of a call with Robin. Then
Robin asks at 20:00 "Can you send it?", and Alex says "Tomorrow" at 20:04. The transcript showed "Tomorrow" at 17:04. Now it stands at
20:04, and the play button at 20:04 plays that word.

## Results

On the Mac, 2026-12-26, on a copy of the owner's store.

- **The other recordings:** 151 meetings of the app with 75,458 lines, and 100 records with 59,847 lines. One differs,
  the recording above. On no other recording do more than 6 lines agree on a distance of more than 60 seconds. There it is 200.
- **That recording:** 339 lines move by 1,155 seconds. 279 lines were misplaced by the strict count of words, and 18
  fit both places after the move. 744 lines are 677, and none has the name "Me".
- **Our own microphone** finds minute 29 of the new file at -0.1 seconds with a correlation of 0.91. In the source's file it
  is there at -1,155 seconds.
- **Items:** all 418 items that name one line by its number name the same line. 3 ranges became several items, and 7
  guesses on second copies went away.
- **The report:** two recordings have zeros in the microphone while live words go on. In the other one the microphone was
  muted: up to 10 words a minute, most of them echo of the call. The lost part had 40.
- **Time:** the check of all 101 meetings takes 3 seconds, the repair of this one 30.

## Rejected

- **Move the lines at each read and leave the items.** Every answer on the old times would name another line.
- **Give each reader of the sound the shift of the channel.** About fifteen places read the file by themselves: the
  loudness, the echo, the voices, the word times. One that is forgotten compares two moments.
- **Read the loss from the zeros at the end.** They say how much is lost and not where, and a muted channel has zeros too.
- **Use the app's own mark of the dictation.** It gives the exact second here. Five recordings have one, and only this one lost sound.

## Consequences

- The move is right to about one second, because the live words have no times of their own inside a line.
- 29 lines of the recording fit no place well, 12 of them of one word. They stay at the time of the short file, so some of
  them can be wrong.
- Where the sound is lost nobody has words, also not the live lines. Our own recorder has the sound when it ran.
- A meeting that was joined from two recordings before this decision is not repaired. `audio lines` says so.
- A voice sample that was cut from the moved side keeps its old seconds. It still teaches. `audio lines` counts such samples.
