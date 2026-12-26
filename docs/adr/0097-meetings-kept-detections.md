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

## A recording may be eight hours long (2026-12-26 05:27)

A recording over three hours had no voices at all, and so no guesses: every sound above the limit was refused, also the
part below it. No measurement and no decision stood behind the three hours. They came with the first bounds of the worker.

One track of real speech, joined from several recordings, with the `global` grouping and the CAM++ voices (M4 Max, load
50 to 190):

- **2.97 hours:** 93 s of CPU, 1.9 GB in the worker, 1,923 turns.
- **5.3 hours:** 139 s (132 s of CPU), 3.5 GB in the worker, 4.0 GB in the run that holds the sound, 3,438 turns.
- **8 hours:** 190 s (182 s of CPU), 4.1 GB and 7.1 GB, 5,255 turns. The time limit for this length is 3,120 s.

So the time grows with the length and not with its square, and the limit is now eight hours for each file. The bounds of
the worker's answer grew with it (40,000 turns, 20,000 warnings, 8 MB), because the liveliest real hour had 1,486 turns.

- **Of a longer recording the first eight hours are heard**, and the job says from which time on nothing was. A refusal
  would lose the part that can be heard. A Mac with little memory was not measured: the run needs about 1.4 GB for each
  hour of the recording.
- The echo of the loudspeakers has the same bound and now also reads the first part. It threw before, and that ended the
  whole run. The loudness of the two channels has no bound on the length.
- **Rejected: hear a long recording in parts and join the voices.** It needs a new rule for who is who across the parts,
  and of all recordings so far only one, of about 11 hours, is longer than the limit.
