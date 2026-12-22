---
status: Accepted
date: 2026-12-22
---

# The voices found in a recording are kept beside it, and a later run listens again only when something changed

To find the voices, the engine decodes both channels and runs two models on them. That is 89 to 97 % of the time of a
run, and it kept nothing. Since the engine runs by itself after a recording (ADR 0087), `finish` came second and did the
same work again, and so did every run after an answer.

## Decision

1. **Each channel's detection is kept in the meeting's `evidence/voice-turns.json`**: the anonymous turns, the pooled
   vector of each voice, and a silent channel as silent. It lies beside `voice-lines.json`, which already holds the
   vectors of the lines, has the same file mode, and goes away with the meeting.
2. **The key is everything the detection depends on**: the digest and address of the sound, both model digests, the
   versions of the two runtimes, the diarizer, the grouping rule and its constants, and the bound on the number of
   voices from the seats. A change of one of them is a miss. The file is a cache: a damaged one is a miss too, and a
   failed write never fails the run.
3. **No name is in it.** Answers change names, so names are derived again on every run.
4. **A detection that was stopped or refused is never kept.**
5. **A benchmark replay never reads it.** `finish.ts --record as-is` clones the whole folder of a meeting, so it removes
   the file from the copy. A replay measures the grouping of its own code.

A change of the grouping's code that changes its result must also change `globalRule` or `globalLocalVoices`
(`GlobalVoices.ts`), as `RecordingCapture` already asked. Otherwise the meetings keep the old groups.

## Measured

One benchmark meeting with two recordings, together 100 minutes (`runGuess` on a scratch copy, 2026-12-22, a Mac under
load 40 to 80):

- **The step that finds the voices:** 293 s and 372 s when it listened, 45 s and 73 s when it read the kept file. The
  rest of that step decodes the sound, whose digest is part of the key, and hears the single lines.
- **The result is the same.** The run from the kept file and a run that listened again on the same record gave the same
  2,039 items. The two detections, made on separate runs, were the same file byte for byte (190 KB).

## Rejected

- **A process that stays alive and holds the results.** The command line, the service and the job are three processes.
- **The machine-wide cache folder.** Voice vectors belong to one meeting and must go when it is deleted.
- **`RecordingCapture` as the file.** It is the strict transport between two sandboxes of a benchmark: a missing row is an
  error there, and here it is the normal first run.
