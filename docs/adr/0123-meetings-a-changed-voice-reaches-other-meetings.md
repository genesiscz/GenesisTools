---
status: Accepted
date: 2026-12-22 20:55
---

# A changed voice reaches the other meetings where it changes a name

Since [0119](0119-meetings-the-engine-guesses-again-after-answers.md) an answer changes the other lines of its own
meeting. It also teaches the voice library, but a meeting that exists already heard of the better voice only when
somebody started a run there. So the owner was asked about the same colleague again. A correction of a sample had the opposite
gap: it deletes every guess that names the person, as speaker or as rival, in every meeting, and those lines had no name
until somebody started a run.

## Decision

1. **One small file holds the round of changes** (`meetings-cache/voice-round/state.json`, `voice-round.ts`): when voices
   changed first and last, in which meetings, and which samples were usable when the engine looked last. Four places write
   it: a person's statement about who speaks, a correction of the voice library, a sample added by hand, and a sample
   that a later learning pass saved. It holds ids and names, never a voice.
2. **The usable samples count, not the file.** The look compares the samples that may support a guess now
   (`RecordingProfiles.usable`) with those of the last look. That covers one more, one less, a move, a refusal and a
   sample that somebody's hearing settled. A doubted sample starts nothing, and neither does an answer that was undone.
3. **The engine looks after ten quiet minutes over all meetings**, on power, never during a recording. The look is its
   own process, because it reads every meeting. It changes nothing.
4. **A meeting runs only when a name would change there.** The look names the kept voices
   ([0097](0097-meetings-kept-detections.md)) once with the samples of before and once with those of now, by the engine's
   own rule for saved voices. It asks for a run when some voice of 30 seconds or more gets another person, or crosses
   the 80 % where a guess shows as a plain name. Then it compares the new name with what the lines of that voice show
   today, because seats, the call and the meeting's own answers name voices too. A voice whose lines read that name
   already does not count. Neither does a voice with fewer than three lines that a run may still name, or the voice of a
   person whom three or more answers of that meeting name.
   **A meeting where a correction opened guesses always runs** (item 10): the names may be the same, but only a run can
   say so. An Undo that gives the guesses back takes the meeting off this list.
5. **What is left out, and why:**
   - its project says `off`;
   - its own answers came last, so its own run knew everything (not when a correction opened guesses there);
   - it is a copy of another recording, which exists to compare two ways of work;
   - the engine compares no saved voice there: the meeting has a project and a list of its people, but no seats;
   - no changed person can speak there: not a participant, not in a seat, not shown as a guess, and the people of the
     meeting are known. With an unknown roster everybody can speak, as in the engine;
   - a person or an agent decided every speaker range;
   - its voices are not kept, so a run would change nothing.
6. **The run is the one after answers**, with the trigger `voices` and the lowest rank: the kept voices, no model, no
   change to a decided line, and no change to an open question that somebody may look at. Every other job goes first, and a
   run for a voice stops for it. While voices still change, a waiting one waits.
7. **The job says why** (`reason`): "The voice of Alice got better in another meeting", or "was corrected".
8. **`engine.otherMeetings`** is `guess` (the default) or `off`, global or for one project.

9. **A correction reaches only the guesses that rest on the sample** (added 2026-12-22). A guess of the engine that checks
   each sample counts when the sample was usable, was saved before the meeting was written last, and is of another
   recording. An older guess, which took every saved sample, counts by the name alone, as before. In a move the person who
   gains the sample loses nothing. A name that an agent confirmed still opens by the person and the time
   ([0118](0118-meetings-agent-confirm-rests-on-samples.md)). On a copy of the owner's store, the rejection of a sample
   that counts for nobody deleted 87 to 244 guesses before this rule, and none after it (8 samples tried).

10. **A guess that rests on a corrected sample stays on its line, open and marked** (added 2026-12-22, before it was
   deleted). It shows with its percentage, and its question stays open. A run that compares the voice of the line makes the
   guess again, gives another name or takes it away. A meeting whose voices are not saved gets no run by itself, and a deleted
   guess never came back there: 21 of the 26 meetings with voice guesses in the copy of the store are such meetings. The
   disadvantage: until a run, a line can show a name that rests on a wrong sample. The other choice, a full run for each such
   meeting, takes minutes of CPU for a meeting that nobody opened.

11. **The Undo of an answer does what a correction does** (added 2026-12-22), and so does another answer to the same
   question: both take the samples of the answer out of the library. The guesses of other meetings that rest on them, and
   the names that an agent confirmed from the voice (0118), are open again under the token of that decision. The Undo of
   the Undo puts them back. The library cannot check a sample that is gone, so the samples of the last look say whether it
   counted. The meeting of the answer itself is left to its own run.

A worked example with invented people. The owner answers two questions in Monday's meeting and names Cyril. Until now
the library had one sample of Cyril, and now it has three. Ten minutes later the engine compares twelve older meetings. In
two of them a voice that was nobody is now Cyril, so these two run. The other ten keep their names and cost nothing.

## Why ten minutes

The journals of the owner's store hold 105 statements of a person about who speaks. 98 % of the gaps under an hour are
shorter than ten minutes, and 10 and 15 minutes give the same 10 rounds. Five minutes gives 12.

## Why no number of samples decides

The first idea was "no run when the person had enough samples". Measured on ten meetings with kept voices: each person of
the library was cut to n random usable samples, and one more was added (8 draws for each person). Three of the ten meetings
fall out before the comparison.

| The person had | pairs of a new sample and a meeting | a name changes |
| --- | --- | --- |
| 0 samples | 142 | 37 % |
| 1 | 141 | 21 % |
| 2 | 139 | 8 % |
| 3 | 133 | 13 % |
| 5 | 131 | 5 % |
| 10 | 116 | 0 % |
| 20 | 83 | 0 % |

So a limit of three samples would miss real changes, and below it most runs would change nothing. The
comparison costs 2 seconds of CPU for all meetings together, and one run costs about 115.

## Measured

On a copy of the owner's store with ten meetings whose voices were kept:

- The last five rounds of answers that added usable samples would start 2, 0, 0, 1 and 2 runs. The changed people can
  speak in 50 to 64 meetings, so with every voice kept and the same share it would be about ten for a round.
- One more right sample, with the service: the look picked one meeting twice. The runs changed 27 percentages and closed one
  question in one trial, and changed one percentage in the other. No name changed.
- One refused sample deleted 458 guesses in four meetings. Four runs (6.5 minutes on a loaded Mac) gave every line its name
  back. In a second trial 751 guesses in six meetings came back in 3.7 minutes.
- No line that a person had confirmed changed. A correction itself opens some confirmations of agents again, as before.

So the default is `guess`: a round of answers costs zero to two runs of about a minute, and without it a correction leaves
hundreds of lines without a name. The gain of one more sample is small once the meetings have run with the present engine.

## Rejected

- **A run in every meeting of the person.** The owner speaks in nearly all of them, and most rosters are unknown: one
  round would reach 54 to 73 meetings.
- **A limit on the number of samples.** See above.
- **A limit on the number of meetings.** What it leaves out would never run, because the next look compares with this one.
- **A mark in the voice library.** An older build refuses a library with a field that it does not know.
- **The vectors of before in the state file.** The corrections in the library keep the image of a sample, so ids are
  enough. A sample that went away without an image (the Undo of an answer) counts where its person is shown as a guess.
- **To hear a meeting whose voices are not kept.** That takes minutes of CPU, and nobody asked for it.

## Consequences

- A meeting that no run heard since 0097 is not reached. One full run (`jobs start`) hears it.
- The first look after this change knows no earlier one. It sees the samples saved since the round began, and not one that
  the same round took away.
- The look uses the average of a person, as the names of whole voices do. A line that only its own comparison would name in
  another way starts no run.
- The first version of the look compared only the names of the library. In a trial it asked for three runs, and none of
  them changed a name, because the lines read that name from other evidence. The comparison with the lines is from there.
- The look places a voice on the lines by the time of its own recording. In a meeting joined from several recordings the
  later ones have another start, so there the look can ask for a run that changes nothing, or miss one.
- The look knows two rules that name the owner without the library (added 2026-12-22, before that a new sample of the owner
  could ask for a run that changed nothing). A label of the source, or the channel, that names a person of the meeting
  counts as the name that the line shows, and it stays when the library names nobody. At a microphone that no seat
  describes only the voice nearest to the owner's samples is the owner's.
- When only one channel of a recording is kept, the run writes nothing and says that the voices are not saved.
- Somebody with three or more answers in a meeting can have a second voice there (a phone, a cold). The engine names that
  one from the answers too when it is close to them, so the look does not count it. It can miss a second voice that is not.
- Whole voices (`meetings.voices.wholeVoices`, off by default) are not in the comparison.
- Two people merged into one start no run, because no sample changed.

## Note, 2026-12-23 00:56: an answer about a shared voice starts the same run

The job `voices` also comes to a meeting whose question waited for the answer of another one
([0128](0128-meetings-one-question-for-a-voice-of-several-meetings.md)). It says so as its reason.
