---
status: Accepted
date: 2026-12-22 03:52
---

# A recording without a project is compared with every saved voice, and it asks which project it looks like

Of 96 recordings of five minutes or more, 26 have no project. The voice library and the list of possible people both
started at the project, so these recordings compared no saved voice. Their transcripts showed `Person 1` for
colleagues whose voices are saved.

## Decision

1. **`RecordingProfiles.everybody` reads the guess tier with every owner of the library as a candidate.** All checks of
   [0079](0079-meetings-person-samples-as-guesses.md) and
   [0089](0089-meetings-doubtful-and-older-samples.md) run. It returns the guess tier alone, so a sample found this way
   never applies a name. It adds no sample and changes no enrolment.
2. **`nameGroupsByLibrary` names a voice with it** (`engine/identity/LibraryNames.ts`), only where nobody named the
   voice yet, and only when the meeting has no project or no list of its people. A project meeting whose seats or
   attendance say who was there keeps the voice pass that it had.
3. **An open list needs more than a closed one: 65 % and 30 seconds of speech.** Each voice stands alone against
   everybody. When somebody was seen in the meeting (attendance without a project), only those people compete, under
   the limits of a closed list, and nobody is named because he is left over.
4. **The recognised people are the last source of the list of possible people** (`voices`, after the calendar). Such a
   list says who was heard, not who else was there. So a verb form or a way of talking only rules a person out, as at a
   microphone without seats ([0090](0090-meetings-voices-at-a-shared-microphone.md)).
5. **The project is a guess in the question that already exists.** `proposeProjects` gets three more signals: the
   recognised voices, the people who were in one project's earlier meetings more often than in any other's, and the
   words of a project's own dictionary that were said. When the best project leads by 20 points, the question says "This
   looks like X". The doors are the ones that existed: the decision inbox, `assign proposals`, `assign apply` and the
   REPL's `assign`. Nothing sets a project by itself.
6. **One question stays open.** When the engine's own run finds voices that point to another project than the open
   question names first, the new question is claimed and the old one is withdrawn.
7. **A project that a person sets runs the engine once more through its queue** ([0087](0087-meetings-engine-jobs.md)), with the trigger
   `project-set`. A yes to the question and `meetings set --project` do the same. It is an automatic run: it obeys
   `engine.afterRecording` and waits for power. It starts only when the engine had already finished with the meeting.
8. **The note of the job says what ran**: which saved voices were compared, how many people have a guess, and how many
   voices keep a number.
9. **The benchmark gets the lane `--record bare`.** It takes the project, seats, participants, attendance, calendar and
   platform from the record. It also takes the names from the provider's copy, because the engine reads the people and the
   speakers from there. The user's own name stays: 14 of the 26 real recordings have it in that copy.

## Results

- **Voices, without a replay** (the saved voice groups of the benchmark meetings through `nameGroupsByLibrary`, at
  `59780850cc`): 16 call voices speak for 30 seconds or more, and the truth of 14 is known. 8 of the 14 get the right
  name, none gets a wrong one, and 6 keep their number, mostly people with too few samples.
- **A person taken out of the library**: none of the 14 voices got another person's name. Over parts of 30 to 240
  seconds and whole voices, 2 of 982 tries got one at 65 %.
- **The limit was chosen on the same recordings that check it.** 65 % is therefore a value that fits these voices, and
  not proof for a new one. A check that is honest about this chooses the limit from the other people and tests it on the
  person left out. It then picks 50 to 59 %, and fails for the two hardest people: 50 of 720 strangers got a name. That is
  why the higher fixed value stays.
- **The project, hidden from 66 meetings that have one**, with only what was known before each meeting: where the
  question says "looks like" (a lead of 20), 34 are right and none is wrong. Today's reasons alone reach that lead in 19,
  all right. At a lead of 10 it is 46 right and 1 wrong, against 24 and 1. With the voices and the words alone it is 27
  right and none wrong at 20, which is a best case: it takes every named person with a sample as recognised. One project
  holds 46 of the 66 meetings, and some dictionary words may come from the meeting that they are checked on.
- **Cost**: `assign proposals` takes 0.2 s more processor time (1.54 to 1.74 s).

## Rejected

- **The strict tier across projects.** It applies names without a question. One wrong match would then name a stranger.
- **A limit chosen by the data at each run.** See the check above: it goes too low for the people who are hard to tell
  apart.
- **To set the project when the lead is large.** The project decides the dictionary, the people and where the export
  goes. No wrong guess in 34 is a small sample, and one yes costs the user one click.
- **A new question topic for the project.** The assign question already has its doors, its answers and its undo.
- **The people of a calendar entry as history.** After a wrong entry is unpaired, its people would still point to that
  project. The measurement lost nothing without them.

## Consequences

- A known person in a recording without a project is a guess with a percentage. A stranger nearly always stays a number,
  but can get the name of a saved person as a wrong guess: 2 of 982 tries in the check above passed the limit of 65 %.
  Every such guess asks: the basis `everybody` never reaches the sure band.
- A person whose voice was never confirmed is not found. The answer to the question teaches it, as before.
- The search reads every saved profile. It grows with the library, not with the project.
- An answer in a recording without a project does not name the other groups of the same voice, because that step belongs
  to the voice pass that needs a project's people.

## Note, 2026-12-23 00:56: whole voices are in the comparison

`RecordingProfiles.everybody` now reads whole voices ([0094](0094-meetings-whole-voice-of-an-answer.md)) beside the
samples, and an answer in a meeting without a project teaches its whole voice. Such a meeting can save no sample, so its
answers reached no other meeting. The limits stay at 65 % and 30 seconds: no judged voice got a wrong name, and none of
32 voices got another person's name with their own person taken out
([0128](0128-meetings-one-question-for-a-voice-of-several-meetings.md)).
