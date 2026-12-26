---
status: Accepted
date: 2026-11-18
---

# Retire eligibility helpers after checking their callers

After room R4 and library P6, inspect callers of `presenceAt`, `storedPresentAt`, `microphoneCandidates`,
`MutedCallLines` and `callMutes`. Delete a helper once its production callers are gone. Record the reason for
any remaining reader. Blanket deletion could remove a legitimate recorder observation, while keeping unused
eligibility paths would invite conflicting speaker choices.

`.claude/plans/2026-11-18-MeetingsArchitecture.md`, "P5A: A5. Callers move to the new modules; legacy doors are deleted".

## 2026-12-26 06:39: the callers after the move, and one reader per question

- `MutedCallLines` and `callMutes` are gone. No production caller built the mute index, and each caller of the two
  functions that took it passes `LineSpeakers`, which reads the mutes over the whole line.
- The ranges of a shared call take their candidates from `LineSpeakers` alone. They read the stays at the first second of
  a line before, and the eligibility reads them over the whole line.
- `storedPresentAt` stays, behind `personPresent`. A speaker question asks it through `presentInQuestion`: a person can
  answer it who was in the call at a line that it decides or at the clip that it plays. The readers asked at the first
  second of the question. A question about a whole voice reaches over the meeting, so on 15 of 231 open questions they
  took 78 of 977 names away, most of them people who were in the call when the clip was spoken. Now it is 16 names, and
  nobody of them was in the call at a line of the question.
- `presenceAt` stays for the order and the signature of a question, for a range that covers no line, and for a line whose
  eligibility offers only the person whom the voice excludes.
- `microphoneCandidates` stays: it says who sits at a device, for the evidence output, and an unsure channel does not
  change that. It ignores a call control on a seat, as `speakersFor` does. On 27 meetings with seats the two now agree on
  every line whose channel is known. Before, they gave two people and one person on 519 lines of one meeting.
