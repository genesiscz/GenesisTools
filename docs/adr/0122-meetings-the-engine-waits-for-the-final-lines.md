---
status: Accepted
date: 2026-12-22 21:17
---

# The engine waits for the final lines of a source, and a finish reads them

A meeting app writes live lines during a call and replaces them after it. The final text has another number of lines,
and it has speakers where the live lines say only "the microphone" or "the call". On 25 recent meetings the final text
came 21 seconds to 5 minutes after the end, and once 24 hours after it.

Two parts of the engine did not know this:

- The run after a recording started when the meeting had an end, so it could name lines that were gone a minute later.
- A finish reads only the record's own copy of the source. 16 of 73 meetings kept a copy of the draft (one had 1,907
  lines, all of them "Me"; its final text has 1,187 lines of three people), and the window showed the final lines.

## Decision

1. **A source says when its lines are a draft** (`SourceMeeting.draft`). Wispr Flow: there are live lines and no refined
   text, or the recording had a later stop than the one the refined text covers.
2. **A run that starts by itself waits for the final lines**, for at most 48 hours, and then takes what is there. A run
   that somebody asked for takes the draft after ten minutes, because someone waits for it.
3. **A finish brings the record's copy up to date first** (`refreshSavedSource`), from this Mac only, and then reads
   only that copy, as before. A source that cannot answer leaves the copy as it is. A joined record owns its copy.
4. **A source without lines never empties a copy with lines.** The app lost them (deleted, withheld), and the record's
   copy exists for that case.

## Considered

- **Run on the draft and again on the final text.** Rejected: the first run asks questions about lines that then go
  away, and a person can answer one between the two runs.
- **Save no copy of a draft.** Rejected: when the app never writes its final text, the draft is all there is.
