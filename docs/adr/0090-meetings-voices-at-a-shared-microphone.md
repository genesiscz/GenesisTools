---
status: Accepted
date: 2026-12-22 00:53
---

# With several voices at a microphone and no seats, only the owner's own voice keeps the owner's name

The channel says that a line came from the microphone. It does not say who sat there. Without seats the engine took
the microphone for the owner alone, so every line of it got the owner's name at up to 95 %, also a line on which the
engine itself heard another voice. The run after a recording ([0087](0087-meetings-engine-jobs.md)) starts exactly
this mode by itself: nobody has said yet who was in the room.

## Decision

1. **The rule reads the voice groups of the microphone** (`engine/evidence/SharedMicrophone.ts`). It is on when two or
   more groups last on one track and the seats name nobody at the microphone. A group lasts when it has 30 seconds of
   speech and eight separate lines of its own voice over one minute. Lines of a main voice only do not count here: a
   grouping can cut one person in two, and the second part then holds almost no line alone.
2. **The owner's group** is the one that a person's decisions give to the owner. Without such a decision it is the
   group nearest to the owner's saved samples, from a cosine of 0.55 (`groupAnchors.loneFloor`). Without a sample, the
   last lasting group that nobody else has is the owner's, once the others have a name.
3. **A line of the owner's group is not changed.** A line of another group loses the owner as a possible speaker, in
   every rule and also in what an earlier run wrote. The same holds for a line that another group speaks for the most
   part (`lendsItsName`: 60 % of its speech and 0.6 seconds). A line without one clear voice keeps the owner at 50 %
   at most. When no group is the owner's, no microphone line has his name.
4. **The transcript shows such a line as "another person at the microphone"**, or as "one of several at the
   microphone" while the owner's voice is not known.
5. **One question for the meeting asks who the voice is.** It stands outside the question budget, decides every line of
   that voice, and offers the owner last, because the grouping can hear one person as two. The next voice is asked
   about after the answer, and no voice is asked about twice. The other lines of the rule ask nothing.
   The answer decides the lines that the voice speaks alone (since
   [0116](0116-meetings-an-answer-names-what-was-played.md): the ones that its clip plays, and the others take the
   name as a guess). It lends its name to the lines that the voice speaks for
   the most part as a guess, with the confidence of an answered group (`answeredShare`) lowered by the share of the
   line (`mainVoiceConfidence`). The voice pass cannot do this here, because it needs seats.
   In `automatic` the question about the whole voice of [0088](0088-meetings-words-witness-and-agreement.md) takes the
   place of this one, and the two never ask about the same voice.
6. **The plan reads cosines, not vectors** (`SuggestInputs.microphoneGroups`), so a test or a replay needs no sound.

## Results

All on the Mac, in the worktree of this change, on the saved voice groups of earlier runs. No sound was read. The
scripts and the saved results are in the local folder `experiments/2026-12-22-p11/` of the meetings benchmarks. The
base is `17e3a74f4d`.

1. **Three recordings with several voices at the microphone and no seats** (`all.sh`, `measure.ts`). Lines that show
   the owner at 80 % or more while the engine heard another voice: 45, 140 and 513 before, 0, 0 and 0 after. The voice
   groups are the truth here, not a person's ear. No line of another main voice shows him either. The answer to the
   one question names 46, 95 and 495 lines (15, 36 and 244 as decided lines, the others as guesses).
2. **Ear truth, on seven benchmark meetings with the seats taken away** (`ear.ts`, and the full plan in `measure.ts`).
   113 microphone lines are named by ear: 81 are the owner and 32 are not. Before, all 32 showed the owner. After, 31
   lose his name. One line keeps it, because its main voice is the owner's. The owner loses 5 of his 81 lines.
3. **The voice groups are pure enough for the answered name.** Of the ear-named microphone lines, 31 of 32 in another
   person's group and 80 of 81 in the owner's group belong to the person whom the other ear lines of the group name.
4. **Without a saved sample of the owner**, no measured microphone line of the three benchmark meetings with several
   voices shows his name before the answer.
5. **Nothing else moves.** Eleven replays give the same record item for item (`same.ts`): the seven benchmark meetings
   with the seats they have, two of them also without seats, and two more recordings.

## Rejected

- **Keep the owner at 50 % on a line whose main voice is another group.** This saves 2 of his 81 lines. But of 21 such
  ear-named lines 19 are another person, and after the answer the line still had his name and not the answered one.
- **Give the other voice the name of a person from the library.** Without seats nothing says who can be in the room,
  and the best cosine of a stranger is somebody.
- **Count a group from all lines where it is the main voice.** In one meeting with one person at the microphone the
  second half of a cut voice then lasts, and 15 lines of the owner lose his name.
- **A confidence that falls with the cosine.** The other person's voice reaches 0.64 to the owner's samples in one
  meeting, so only the comparison between the groups of the meeting separates them.

## Consequences

- A meeting with one person at the microphone does not change: the rule is not on, and every other path is as before.
- The rule needs the voice groups, so the modes that read no sound still give each microphone line to the owner.
- When one voice group holds two people, the owner keeps the lines of both. The grouping decides that, not this rule.
