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

## A voice far from the owner's samples (2026-12-23 01:44)

Two cases stayed. In a recording of nine minutes three other people each said seven to ten lines. None of them lasted
by decision 1, so 27 of their lines had the owner's name at 95 %. And in two meetings the seats said that the owner was
alone at the microphone, while a second voice spoke there for 20 minutes in one of them, between the owner's lines over
the whole meeting. The seats won, and 249 lines of that meeting had the owner's name at 80 % or more.

7. **A voice is another person's when the owner's own voice is on the same track and the voice is far from it.** The
   owner's voice has a cosine of 0.7 or more to the saved samples, and the other one is at least 0.4 lower
   (`STRANGER`). From 30 seconds of speech and one line of its own such a voice counts, with any number of lines.
8. **Seats that put the owner there alone do not stand against such a voice** (`ownerIsNotAlone`). The run is planned
   again as if nobody had described the room, so every rule for an open room holds, also the question about the whole
   voice. The saved seats do not change. The result of the run says that it did not use them. Seats with a second
   person at the microphone stand as before.

Measured on 109 voices at the microphone of the store (`voicegap.ts`, local folder
`experiments/2026-12-23-owner-not-alone/` of the meetings benchmarks). 34 of them stand beside a voice of 0.7 or more.
People had judged lines of six voices that are 0.47 or more lower: five are other people, and one holds two people. The
two judged voices that are the owner's on another microphone are 0.31 and 0.35 lower. Nobody had judged a voice between
0.35 and 0.47. A run of 14 meetings on a copy of the store changed three, the ones above. The other 11 have the same
lines and the same questions. The long meeting has 5 questions about speakers now and had 12.

Rejected:

- **A limit on the cosine alone.** The owner on another microphone was at 0.46, and a voice of somebody else at 0.40.
- **Take the seats away in the record.** A person can have set them, and the next run hears the same voice again.

What it costs: the seats also limit how many voices a microphone can have, so the first full run of such a meeting
listens to the sound twice (114 seconds for a meeting of 136 minutes). Both results are kept. A run on kept voices only
changes nothing in such a meeting until a full run has listened for an open room. The preview of settings in the window
still shows such a meeting with its seats.

## A voice between the owner's and a stranger's (2026-12-23 08:05)

Rule 7 leaves a gap. A person judged two lines of a meeting that showed the owner at 95 and 98 %, and somebody else spoke
on both. Their voice is 0.38 farther from the owner's samples than the owner's own voice, so it was no stranger, and it
says too few lines to last by decision 1. Of the judged voices of the store that are 0.2 to 0.4 farther, about half are
the owner on another microphone, and the other half are other people. The distance cannot decide there.

9. **From 0.2 on such a voice is doubtful** (`STRANGER.doubt`), when it speaks for 30 seconds or more, does not last by
   decision 1, and no person's decision names it. Its lines keep the owner's name as a guess of 50 % at most, as an
   unclear voice does (decision 3). One question asks: "This voice at your microphone does not sound like you. Is it you,
   or who is it?" The owner stays the last choice, and the answer decides the lines as in decision 5.
10. **It never counts as a second person in the room.** Seats that put the owner there alone stay in force beside it
    (decision 8 needs a stranger).

The clip of a question about a voice at the microphone is now a line that sounds like the voice, when there is one
([0129](0129-meetings-a-line-is-judged-by-its-own-sound.md)).

## One lasting voice, and a person who says that it is not the owner's (2026-12-23 13:06)

Decision 1 starts this rule at two lasting voices. With one, every voice of the microphone was the owner's at 95 %, whatever
a person had said. A guest who speaks alone at the owner's microphone, while the owner only listens, had the owner's name on
every line. Somebody who named the guest on one line changed that line and no other one.

11. **A person's word starts the rule for one lasting voice too** (`doubtOfLone`). When they named that voice as somebody
    else, its lines take the name as in decision 5, and the owner is looked for among the short voices. When they gave a
    short voice to the owner and said nothing of the lasting one, the lasting one is doubtful as in decision 9: the
    owner's name at 50 %, and one question.
12. **The owner's samples stand against both.** A voice at 0.55 or more stays the owner's beside a short one that is also
    his. Against a person's name for the voice itself they need 0.7, because one line of somebody else can lie inside the
    owner's voice. One meeting of the store has such a line, in a voice at 0.92.

No meeting of the owner's store changes by this today: of 20 meetings without seats and with at most one lasting voice,
two have a second short voice, and nobody named one of them.
