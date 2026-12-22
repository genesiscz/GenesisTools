---
status: Accepted
date: 2026-12-23 00:55
---

# One meeting asks who an unknown voice of several meetings is, and the others wait for its answer

Each meeting asked about its own voices. A colleague whom nobody has named yet was asked about once in each meeting, and
no question said that it was the same voice. The kept voices of all meetings
([0123](0123-meetings-a-changed-voice-reaches-other-meetings.md)) are enough to see it.

## Decision

1. **Voices are compared by the engine's own rule for a saved voice, and join from 90 %.** That is a cosine of about 0.79.
   Both need 30 seconds of speech, the same side of the call and the same encoder. Every voice of a group is near every
   other one, so a chain never joins two people (`engine/identity/SharedVoices.ts`).
2. **These never join**: two voices of one recording, two voices that the facts of their meetings give to two people or
   take from one ([0125](0125-meetings-witnesses-name-and-teach.md)), two voices that a person told apart, and
   the copy of a recording.
3. **Every voice with an open question takes part, not only one without a name.** A weak guess in one meeting and
   `Person 1` in the next one are two questions about one person.
4. **One question asks**: the one with a clean clip, because its answer teaches a sample, and else the voice with the most
   speech. It says "This voice speaks in 5 meetings, 42 minutes in all." The question that asks stays the one that asks,
   so a new meeting never moves it.
5. **The others wait.** They are closed with the reason `asked-in-another-meeting` and without a decision. The meeting
   keeps the number of the voice and says where the question is open: `meetings show`, each line, the service and the REPL.
   No question is closed while somebody may look at it.
6. **A skip, "somebody else" and "none of these" are decisions about their own meeting.** The next meeting asks at once.
7. **An answer sends the others to compare the voice again**, with the job `voices` of 0123. When the run finds the
   person who was answered, it shows the guess with its percentage and asks nothing, because somebody was asked
   already. When it finds another person or nobody, the question of that meeting asks after all. An Undo of the answer
   brings the state from before back. When `engine.otherMeetings` is `off`, no run comes, so the next meeting asks.
8. **The answer teaches the whole voice** as a guess ([0094](0094-meetings-whole-voice-of-an-answer.md)), also when
   `meetings.voices.wholeVoices` was never set. None of the asking questions in the store has a clean clip, so without
   this the answer would reach no other meeting. A saved `off` stops it.
9. **A person can say "these are not the same voice"**: `tools meetings voices apart`. It is kept in
   `voices-apart.json` beside the meetings, with a line of each voice, so it still holds when a run gives the voice
   another id. `tools meetings voices unknown` lists the unknown people of several meetings.
10. **One setting, `meetings.voices.unknown`**: `once` (the default) or `each`. `each` gives every meeting its
    question back, with the text from before.
11. **The state is in the question** (`evidence.sharedVoice`). A look at all meetings runs after each run of guesses and
    each finish. It reads saved vectors only and takes 0.5 to 0.9 seconds with 100 meetings. An answer follows the links in
    the question and reads no vector.

**A meeting without a project takes part in whole voices.** Before, it neither taught nor used one, so its answer
reached nobody: it can save no sample either. Now it teaches whole voices and guesses from them. The guess is one of
[0096](0096-meetings-recording-without-a-project.md): 65 %, 30 seconds, the basis `everybody`, never a name without a
question. A project that saved `off` stays out in both directions.

## Measured

On a copy of the owner's store from 2026-12-23 00:31. The meeting of 4 December is private and is not judged.

**Two people never joined.** 32 kept voices of 15 people in 18 meetings have an ear or a sure name.

| join from | true pairs found (of 58) | pairs of two people joined (of 171) |
| --- | --- | --- |
| 90 % | 42 | 0 |

- The nearest two people reach 60 %. The lowest limit without an error, chosen on one half of the meetings, lies
  between 50 and 65 % over 500 random halves. On the other halves it joined 475 wrong pairs in total, and 90 % joined none.
- With an older set of 16 meetings, 90 % found 158 of 206 true pairs and joined no two people. 75 % joined two.
- With every name hidden, 31 groups reach two meetings or more. Four hold two judged voices or more: 2 of 2, 4 of 4, 7 of 7
  and 2 of 2 of those voices are one person.
- Five voices were left out of the judged ones, because one judged line stood against 20 to 86 lines of the transcript. With
  them one pair is wrong at 90 %, and the transcript and the voice library both say that the ear line is the odd one.

**Questions.**

| open questions | `each` | `once` |
| --- | --- | --- |
| about a voice | 90 | 74 |
| about a voice without a name | 51 | 42 |
| about a speaker, single lines too | 658 | 642 |

12 groups of 2 to 4 meetings. Before the build, a count said 15 with every open voice and 5
with only the voices without a name.

**The answer arrives.** Seven answers on copies of the store, with the runs that follow, 4 to 31 seconds each. Three named
the person whom the voice sounds like, and one named a person without any sample, between two meetings without a
project. After these four, all six other meetings showed the person on the voice at 72 to 97 % and asked nothing. The last
three named a person who does not fit the voice. There the other meetings kept their better guess or asked for themselves.

**A meeting without a project.** Judged voices of 30 seconds or more, before and after. For the last column the
person was taken out of the library first:

| meetings | judged | right | wrong | strangers who got a saved name |
| --- | --- | --- | --- | --- |
| without a project | 6 | 3, then 3 | 0, then 0 | 0 of 6 |
| all, read as if they had none | 32 | 17, then 18 | 0, then 0 | 0 of 32 |

Six voices are few. The second row is there for that reason.

## Rejected

- **A limit from the data.** It picks the lowest value that made no error so far, and that value failed on the other half.
- **Only voices without a name.** It leaves two thirds of the double questions.
- **A new state of a question.** Every reader of the record would have to learn it, and an older build could not read
  the record.
- **A list of the groups in its own file.** It would be a second truth beside the questions. Only what a person said has one.
- **To name the voice in the other meetings at once.** The answer is about one meeting. The comparison of the next run
  gives the percentage, and it can say no.

## Consequences

- An answer about a voice of several meetings teaches more than before, although nobody set `wholeVoices`.
- Two voices of one person with a likeness under 90 % still ask twice: 16 of 58 judged pairs.
- A meeting whose voices are not kept takes no part until a finish or a run hears it.
- The read of all voices for a meeting without a project costs 0.4 to 0.6 seconds more processor time.
- An older build shows a waiting question as a closed one.
