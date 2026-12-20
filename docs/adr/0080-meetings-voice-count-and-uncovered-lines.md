---
status: Accepted
date: 2026-12-20
---

# The whole-recording grouping keeps 6 % of each row, and the segmentation stays as it is

ADR 0074 made `global` the automatic diarizer. Two defects stayed, both measured on its own benchmark:

1. It counts voices with the eigengap of a pruned cosine graph (the spectral recipe of 3D-Speaker), and the count was
   wrong on 4 of the 16 AMI test meetings: 2 voices for 4 people (TS3003a), 5 for 4 (IS1009d, ES2004a) and 4 for 3
   (EN2002c). The pooled DER was 23.31 %.
2. On the workshop meeting of 2026-11-12 (4 people at the room microphone by the truth ledger) it made 2 voices, and 7
   of the 20 room truth lines of the first truth set were covered by no voice (pair F1 0.403).

## Decision

1. **The pruned cosine graph keeps the 6 % most similar entries of each row** (`globalRule.keepShare` 0.06, at least
   6 entries as before). The recipe kept 1.2 %. Everything else of the count stays: the eigengap of the unnormalised
   Laplacian over the first 15 eigenvalues, k-means on the eigenvectors, clusters of 4 vectors or fewer join the
   nearest large one, centres at cosine 0.8 or more merge, and the people at the seat plus one cap the count.
2. **The AMI development split is all meetings of its list**, no longer the first 6. The mirror returned HTTP 503 for
   TS3004a and TS3004d on 2026-12-20, so the split holds 16 meetings. A rule chosen on the first 6 alone failed on
   the test split (Rejected, first item).
3. **The segmentation stays as it is.** Of the 7 uncovered lines, 5 hold as much room silence as speech or more
   inside their own span, and the other 2 hold speech that the grouping splits between two voices. No line is
   uncovered because the segmentation missed far speech or overlap (Results, item 4).
4. **A saved recording capture made under another grouping rule is a miss.** `RecordingCapture.lookup` compares the
   capture's `globalRule` and `globalLocalVoices` with the current ones. Before, a benchmark that reads a saved capture
   (`whole-meeting.ts` reads `turns.json`) would have returned the old rule's groups as the new rule's.

One way a sparse graph counts too many voices, and the one the test `two small modes of one voice stay one voice`
pins: a person heard in two conditions gives two tight modes of vectors under the merge cosine. With 1.2 % of each
row, every row finds its nearest entries in its own mode, so the two modes are two components and the eigengap
counts two voices. With 6 % the rows of a small mode reach the other mode (the test: 3 voices at 6 %, 4 at 1.2 %).
The AMI meetings were not checked mode by mode; the numbers below are the evidence for the rule.

## Results

All AMI numbers: single distant microphone, collar 0, overlap scored, no speaker count given. "Before" is the code of
`e8f07ea809`, "after" the code of `c4c98c29f2`. All runs on the Mac, in the worktree of this change. The capture
guard (decision 4) came after these runs, at `84da2f337d`; none of the runs below reads a saved capture.

1. AMI test split, 16 meetings. Before: DER 23.31 % (missed 11.20, false alarm 4.15, confusion 7.96), count exact on
   12 of 16. After: DER 22.32 % (missed 11.20, false alarm 4.15, confusion 6.97), count exact on 14 of 16. Fixed:
   IS1009d, ES2004a (5 to 4), EN2002c (4 to 3). Still wrong: TS3003a (2 for 4). New miss: IS1009a (3 for 4, DER
   24.4 to 28.4 %).
   - Command: `bun scripts/benchmarks/meetings/diar/run.ts diarize --corpus ami-sdm --split test --diarizer global
     --jobs 2 --label <label>`, then `run.ts score --corpus ami-sdm --split test --hypothesis <label> --out <file>`,
     labels `d-base` (at `e8f07ea809`) and `d-k06` (at `c4c98c29f2`).
2. AMI development split. The 6 old meetings before: DER 17.60 %, count exact on 5 of 6 (label `d-base`, the same
   command with `--split dev`). All 16 meetings before: DER 21.48 %, 13 of 16 (the same vectors replayed through the
   old rule, see item 5). All 16 after: DER 21.03 % (missed 7.90, false alarm 5.14, confusion 7.99), 15 of 16, the
   one miss ES2011a with 3 for 4 (label `d-k06`). All 16 development meetings have 4 people.
3. How the keep share was chosen, on the development split only (16 meetings, exact counts and DER): 0.025 13 and
   21.47 %; 0.03 14 and 21.74 %; 0.04 15 and 21.26 %; 0.05 15 and 21.27 %; 0.06 15 and 21.03 %; 0.07 and 0.08 15 and
   21.00 %; 0.1 14 and 21.22 %; 0.12 11 and 23.74 %. From 0.04 to 0.08 the result does not depend on the merge
   cosine (0.72 to 0.8). 0.06 is the middle of that plateau. The test split was then run once with it (item 1).
4. The workshop meeting. Before and after: 2 voices for 4 people. On the 20 lines of the first truth set pair F1
   0.403 and 7 uncovered; on all 49 room truth lines of today's ledger pair F1 0.664 and 11 uncovered. A line is
   uncovered when no voice covers more than half of it.
   - Each uncovered line was read in 0.25 s blocks: speech (the frame model gives speech more than 0.5), quiet sound
     the model calls silence (10 dB or more above the recording's median block level of -45.7 dB), and silence.
     Lines 417, 419, 423, 427 and 428 of the first set are 25, 42, 50, 33 and 15 % speech and 63, 58, 50, 64 and
     75 % silence; their speech is found and the rest of the span is at the room's silence level. The transcript gives
     whole seconds and lets one line end where the next one starts, so a line span holds pauses. Lines 416 and 577
     are 63 and 89 % speech, scored as one speaker (the pair states stay under 0.2), and split between the two
     voices. Of the 4 more uncovered lines of the full set, 201, 297, 994 and 1183 are 69 to 88 % silence.
   - Three clips were cut with ffmpeg (2998 to 3004 s, lines 416 and 417; 3050 to 3059 s, line 427; 3059 to 3080 s,
     line 428): mean volume -30.6, -29.3 and -31.0 dB. In each, loud speech (-16 to -30 dB, speech 0.8 to 1.0) is
     followed by quiet parts at -34 to -45 dB with speech 0.35 to 0.8, then silence at -45 to -58 dB with speech
     under 0.1. The 21 s line 428 has 3 s of speech.
   - The voices themselves: the mean cosine of the vectors under the truth lines is 0.51 within the most frequent
     person and 0.59 between that person and a second one, so no count rule separates those two. The quiet person has
     1 vector of 1.2 s or more under the truth lines.
   - Command for the line scores: `bun scripts/benchmarks/meetings/diar/run.ts diarize --corpus own --split test
     --diarizer global --jobs 1 --label <label>`, then `run.ts lines --hypothesis <label> --out <file>`.
5. Every rule above was compared on vectors saved once per meeting: the frame model's scores of every window and the
   local turns, vectors and windows that `RecordingTurns` hands to the linker, replayed through `GlobalVoices`. The
   replay gave the same pooled DER, the same three parts of it and the same counts as the real runs, on the test
   split and on the development split, before and after, and the same groups, pair F1 and uncovered lines on the 6
   own meetings. The replay scripts are scratch files and not in the repository.
6. The seat bound. On the 6 own meetings the counts are the same with and without the bound, before and after,
   because no unbounded count reaches the bound: the meetings of 2026-11-10, 11-12, 11-19, 11-23, 11-24 and 12-04 get
   2, 2, 3, 1, 3 and 3 voices before and 2, 2, 3, 1, 3 and 2 after, for 2, 4, 2, 2, 3 and 2 people. The bound
   neither hides nor causes a miss there. The misses are the grouping's: 2 voices for 4 people in the workshop, 1 for
   2 on 2026-11-23 (mean cosine 0.51 between the two people's vectors, 0.50 and 0.64 within each), 3 for 2 on
   2026-11-19.
7. The whole finish, at `c4c98c29f2` against the labels of ADR 0076 (`fold5-mine` and `blind-fold3`, the tree of
   `e211a5b8fe`). The finish computed the groups with the new rule: the voice groups of the meeting of 2026-12-04
   went from 6 to 5 in the rehearsal, and the replays read no saved capture.
   - The rehearsal of the five answered meetings as they are: the same as before line by line. Lines without a name
     121, guesses 2242, confirmed 1243, open questions 121, truth 355 right and 4 wrong of 367, person-confirmed lines
     changed 0. The only change: 11 guess lines of the meeting of 2026-12-04 show the same name at 93 % instead of
     60 %, because its room channel now has 2 voices for its 2 people instead of 3. Command: `GENESIS_TOOLS_HOME=<scratch home> bun
     scripts/benchmarks/meetings/diar/finish.ts run --scratch <dir> --arm global --bench <BENCH> --record as-is
     --label d-k06 --jobs 2 --meeting <the five ids>`, then `finish.ts rehearsal --bench <BENCH> --labels d-k06`.
   - The blind run of the eight ledger meetings (426 truth lines): applied names right 50 and wrong 10, no name 366,
     guesses right 120 and wrong 23, questions 105, the same in every meeting. The voice groups went from 5 to 4,
     12 to 6, 6 to 3, 6 to 5 and 6 to 5 on five meetings. Outside the truth lines 17 lines changed their disposition
     (15 to a guess or a supported name, 2 from a guess to no name), 8 guesses changed their name and 319 their
     percentage; no truth
     line covers them, so this run cannot tell whether they are better. Command: `finish.ts run --scratch <dir> --arm
     global --bench <BENCH> --label d-blind-k06 --jobs 2`, then `finish.ts score --bench <BENCH> --labels
     blind-fold3,d-blind-k06`.

## Rejected

- **Count with average linkage, group with the spectral embedding of that count**, chosen on the 6 old development
  meetings (cut 0.425: 6 of 6, DER 17.65 %). On the test split: DER 25.79 % and 6 of 16, with 5 or 6 voices for 4
  people on 9 meetings. This is why the development split now holds all its meetings. The test split was run twice:
  once for this rule and once for the rule of the decision.
- **Average linkage alone** (cut 0.4: 6 of 6 on the old development meetings, but ES2011a 37.8 % against 31.8 %).
  On the 16 development meetings no cut from 0.35 to 0.5 gave more than 10 of 16.
- **The same average-linkage count with clusters under 3 % of the vectors left out** (cut 0.45): 15 of 16 on the
  development split, like the decision, but DER 21.27 % against 21.03 %, and a second clustering and two more
  constants.
- **Choosing the pruning per recording by the ratio of pruning to eigengap** (NME-SC), the **normalised Laplacian**,
  and **a least share of vectors per cluster** (3 or 6 %): 12 to 14 of 16 on the development split, not better than
  a fixed keep share, and NME-SC needs one eigen decomposition per candidate pruning.
- **A lower speech threshold** (the silence state's probability halved or quartered before the argmax). On the 6
  old development meetings halving moved missed speech from 7.41 to 6.11 % and false alarm from 5.27 to 6.73 %, and
  ES2011a went to 6 voices (DER 17.60 to 19.99 %). On the workshop it covered one more line (uncovered 7 to 6 of 20,
  pair F1 0.403 to 0.411). The uncovered lines are pauses, not missed speech.
- **More or other vectors for the workshop**: all 1309 vectors of 1.2 s or more instead of the 800 longest, 800
  spread over time, or every vector of 0.4 s or more with clusters of 2 kept. The same 2 voices, or 3 voices with a
  lower pair F1 on all 49 lines (0.621) and an eigen decomposition of 1694 rows instead of 800.
- **A new speaker embedding or segmentation model.** The workshop's two most frequent people have vectors as similar
  between them as within one of them, so only another embedding could separate them. That costs a model download
  and a new digest pin, a new benchmark baseline for every number above, and a library re-embed of every saved
  voice sample; it was out of scope here.

## Consequences

- The development split now has 16 meetings, all with 4 people. A rule that leans to 4 voices looks better on it than
  it is; the test split (one meeting with 3 people) and the own meetings (2 to 4 people) are the check.
- Two of the four test misses remain: TS3003a gets 2 voices for 4 people, and IS1009a now gets 3 for 4.
- The workshop keeps 2 voices for 4 people. Its targets (2 or fewer uncovered lines, pair F1 above 0.5 on the first
  20 lines) were not reached; the line score cannot reach them while a line span holds more silence than speech.
- Every benchmark capture made under the old rule is now a miss and is computed again.

## Addendum 2026-12-20 15:03: another embedding model does not separate the room people better

The option "another embedding" above was measured and is rejected on evidence.

- `scripts/benchmarks/meetings/diar/embeddings.ts` embeds every room truth line of 1.5 s or more of six own meetings
  with CAM++ and with four other models of the same sherpa-onnx release (NeMo TitaNet-large, WeSpeaker ResNet293,
  3D-Speaker ERes2NetV2 and ERes2Net-large), and scores how often a same-person pair of lines is closer than a
  different-person pair (AUC; 5,161 same-person and 3,109 different-person pairs, no pair crosses a meeting).
- Pooled AUC on whole lines: CAM++ 0.777, ResNet293 0.771, ERes2Net-large 0.763, ERes2NetV2 0.757, TitaNet-large
  0.754. On the speech pieces under the grouping's turns: CAM++ 0.692, ERes2Net-large 0.695, the others 0.669 to 0.675.
- No candidate is higher on two of the three hard meetings (2026-11-12, 2026-11-23, 2026-11-24) without being lower on
  another meeting, in 200 subsample rounds. All five models fail on the same pairs, within about 0.08 AUC of each
  other. So the limit is in the audio or in the truth lines, not in the model, and the model stays.
- A switch would also cost a 4 times larger file, 2.7 times larger vectors, about 7 times the embed time, a re-embed of
  every saved voice sample, and a new tuning of every cosine threshold.

Correction of the workshop sentence in "Considered options": on whole truth lines CAM++ separates the two people with
the most lines well (pair AUC 0.966; mean cosine 0.15 between them, 0.56 and 0.54 within each). The pairs it cannot
separate are the person with the most lines against the two people with few lines: one has a single truth line (pair
AUC 0.24), the other has five (0.78). The values 0.59 and 0.51 above were measured on the grouping's turn vectors,
whose dumps no longer exist; they most likely describe one of those two pairs.
