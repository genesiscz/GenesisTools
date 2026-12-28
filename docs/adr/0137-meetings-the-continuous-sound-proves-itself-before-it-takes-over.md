---
status: Accepted
date: 2026-12-26 06:31
---

# The continuous sound proves that it hears before it takes over from the screen pieces

A meeting records its sound in one continuous session beside the screen pieces. When that session cannot start, or fails
twice within a minute, the pieces record the sound. That fallback was for good: after one slow start a recording of 6.5
hours kept its sound in the pieces, with a hole between each two of them. Sound that was not recorded cannot be repaired
later.

## Decision

1. **The session is tried again while the pieces record on.** The waits are 1, 2, 5 and then every 10 minutes. A try that
   fails changes nothing: no capture restarts, no sound is missing, no notice comes. The waits grow because each try opens
   capture streams. They start again at one minute only after a session that ran for 10 minutes. A tool without
   `audio-record` is not tried again.
2. **A session takes over only when every source gave its first sample.** "Ready" says that the streams opened, not that
   sound arrives. It has 30 seconds for that. A session that lacks a source which the pieces record is refused.
3. **The first sample is the border.** From that sample on the files of the session own the source. The pieces stop a
   moment later, and their rows in `audio.jsonl` are cut at the border (`cutAtHandover`). The file on disk keeps its
   length. So the last piece ends in the millisecond in which the session starts. A piece that began after the border gets
   the length 0. The two sources have a border each, because a microphone can open later than the system sound.
4. **The journal says it.** `sound-events.jsonl` gets a row `handover` for each source. The cut happens in
   `markMeetingSoundLoss`, at the end of the recording or at the next start after a crash. Readers that look before that
   already count an overlap once.
5. **The files of a try stay out of the recording until the take-over.** The session keeps its closed files back, and a
   marker lies in its folder. After a crash the pieces hold that sound, so the salvage leaves the folder out. At the
   take-over the marker goes first and the journal comes second: a crash between them leaves doubled sound, never a hole.
   A held file that cannot be kept fails the try, and the pieces record on.
6. **A quiet tap may take over.** The Core Audio tap gives no sample until something plays, which can be never when people
   meet in a room. When every other source gave a sample, 5 more seconds pass, and the pieces measured the system sound
   in that try and heard nothing, the session takes over. Without a piece meter the try waits for a real sample. The time until its first file is silence and is not called lost. When the pieces did hear
   something, the tap is deaf and the try fails.
7. **A mute, another microphone or a pause ends a try.** A session copies them at its start. The next try starts with them.

A fallback while the recording is paused now also ends the paused captures. They had no sound, and went on without it
after the resume.

## Considered

- **Stop the pieces, then start the session.** Rejected: a start takes 1 to 30 seconds, and each failed one costs that
  sound.
- **Start the session paused and resume it at the take-over.** Rejected: a paused session gives no sample, so nothing shows
  that it hears.
- **Let the running piece end by itself.** Rejected: a mute reaches only the session then, and the piece would keep up to
  30 seconds of what was said while muted.
- **Cut the audio files.** Rejected: the length in the ledger is what every reader uses, and a new encoding can lose
  sound.

## Not covered

A real call never went through this. The tests use the fake capture tool with real processes and the real clock.
