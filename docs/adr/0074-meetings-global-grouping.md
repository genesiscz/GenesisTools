---
status: Accepted
date: 2026-12-19
---

# The automatic mode groups every voice of a recording at once, and the losing diarizers are removed

The `automatic` mode bound the `recording` diarizer. It segments the recording in 10 s windows, carries a voice from
one window to the next when both windows agree on it, and then joins recurring voices in one pass. On the AMI test
meetings it found 74 to 254 voices for 3 or 4 people, and its DER was 44.13 %. A new diarizer, `global`, uses the
same segmentation windows but names the voices of each window anew and groups every local voice of the recording at
once: a spectral rule on the CAM++ vectors finds the number of voices, a second pass places short speech and keeps two
voices of one window apart, and the people seated at the channel plus one cap the number. Five more diarizers were
registered only for benchmarks, and none of them won a test.

## Decision

`automatic` binds `diarize: "global"` (and `speech: "global"`, which the catalog binds with it). `three-pass` extends
`automatic`, so it follows. `legacy` and `guarded` keep `captured`.

The switch had to pass three tests. A switch was allowed only when the ledger test named no line worse: the count of
wrongly named lines must not rise and the count of rightly named lines must not fall.

1. AMI test split, 16 meetings of the single distant microphone, collar 0, overlap scored, no speaker count given.
   `global`: DER 23.31 % (missed 11.20, false alarm 4.15, confusion 7.96), speaker count exact on 12 of 16.
   `recording`: DER 44.13 % (confusion 28.78), count exact on 0 of 16.
   - Command: `bun scripts/benchmarks/meetings/diar/run.ts diarize --corpus ami-sdm --split test --diarizer global
     --jobs 2`, then `run.ts score --corpus ami-sdm --split test --hypothesis global`.
   - Where: the Mac. `global` at commit `955e53d4f9` (and the same numbers at `254810e94d`), `recording` at
     `c75af96c90`. Run again with `--label global-p7a` at `49f8affc0f`, the commit that removed the old diarizers:
     the same 23.31 % and 12 of 16. Only this record and its index row were uncommitted during that run.
2. Own room meetings, pair F1 of the room truth lines (a line belongs to the voice that covers more than half of it),
   with the voice bound each meeting's seats give in production (none, 4 and 5).
   `global`: 1.000, 0.403 and 0.641, with 2, 2 and 3 voices for 2, 4 and 3 people.
   `recording`: 0.636, 0.376 and 0.509, with 134, 378 and 452 voices.
   - Command: `bun scripts/benchmarks/meetings/diar/run.ts diarize --corpus own --split test --diarizer global
     --jobs 1 --label global-seats`, then `run.ts lines --hypothesis global-seats`.
   - Where: the Mac, at the code of commit `713502a3c4`.
3. Names a whole automatic finish gives to the truth ledger, on six own meetings and 297 ledger lines, once with
   `recording` and once with `global`. Both arms named 14 lines right and 10 wrong and left 273 without a name
   (of the lines with only a guessed name, 9 right and 3 wrong). Per meeting, the same in both arms:
   - 2026-11-10: 10 lines, right 5, wrong 4, no name 1.
   - 2026-11-11: 40 lines, right 2, wrong 0, no name 38 (guesses right 4, wrong 2).
   - 2026-11-12: 50 lines, right 3, wrong 4, no name 43.
   - 2026-11-18: 9 lines, right 2, wrong 0, no name 7 (guesses right 2).
   - 2026-11-23: 66 lines, right 2, wrong 2, no name 62 (guesses right 2, wrong 1).
   - 2026-11-24: 122 lines, right 0, wrong 0, no name 122 (guesses right 1).
   - Command: `GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts run --scratch <dir>
     --arm <recording|global> --label <label> --jobs 1 --bench <BENCH>`, then `finish.ts score --labels
     <recording label>,<global label> --bench <BENCH>`.
   - Where: the Mac, a frozen worktree at commit `64884d57a7`, on a scratch store of APFS clones, with a cold voice
     library: the samples that came from the scored meeting or its audio were removed. The later commits change the
     global groups only on a channel that has no burst of 0.4 s or more.

The arms gave the same names although their groups differ, because the verified voice library had no eligible sample
on any of the six meetings: its proof rule accepts only samples of the same project confirmed before the meeting
started. The names on these meetings come from the source labels, the screen and the seats. So this test shows that
the switch does not harm names; it cannot show a gain.

## What was removed

- `sherpa`: the native sherpa-onnx clustering over the whole piece, refused above 300 s. Its class `SherpaDiarizer`
  stays, because `global` extends it and the delegated compute route (`turnsWorker` in
  `src/meetings/lib/compute/local.ts`) runs its native grouping. Only the registry row is gone.
- `sherpa-wespeaker`: the native clustering with the WeSpeaker ResNet34 encoder. The `wespeaker` embedding of the
  `embed` part stays; it is another part.
- `constrained`: native boundaries with joins checked on exclusive CAM++ speech (`ConstrainedGrouping`).
- `frame-aware`: native turns with an overlap check from the segmentation graph (`FrameOverlap` keeps only the frame
  decoding that the global route uses).
- `windowed`: 30 s cores with 10 s of context and an exclusive-speech match between neighbouring windows
  (`WindowedTurns`), limited to 300 s.
- `recording`: the chained windows and the one-pass linker `RecurringVoices`. `RecordingTurns` now always names the
  voices of a window anew and takes its linker and its minimum voice length from the caller.
- `RecordingAssignment`: a recording-wide continuity check that only its own test called. It depended on the
  removed `ConstrainedGrouping`.

No saved shape names a removed id. A meeting and a project save a mode name, never a diarizer. A recording capture
keeps the diarizer id as a free string and lives only in benchmark files, so a removed id is a cache miss, not a
load failure. A read-only search of 202 meeting records found none of the five benchmark-only ids. No loader needed a
migration. The code of `src/meetings/lib/engine` without tests went from 12,791 to 11,955 lines.

## Rejected: adopting FluidAudio

FluidAudio at its defaults scored 24.24 % on the same 16 AMI test meetings (confusion 6.41, count exact on 11 of 16).
That is not better than `global`, and it would add a Swift package and CoreML models, run outside Bun, and need a
process boundary and an install step for the models. It also found 2 voices for the 4 people of the same own meeting
that `global` under-groups, so it would not fix the weakest own case.

## Consequences

- Of the 23.31 points of DER on the AMI test split, missed speech and false alarm are 15.35. The grouping cannot
  change them; only a better segmentation can.
- One own meeting (4 people in the room) still gets 2 voices, and 7 of its 20 truth lines are covered by no voice.
- The capture key now holds the voice bound and no longer holds the one-pass linker's settings, so every benchmark
  capture made before misses once and is computed again.
- A channel with no burst long enough for a vector is one voice, not one voice per 5 s window.
- The ledger test cannot show a gain from the grouping until the voice library proves samples for these meetings.
