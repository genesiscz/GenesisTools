---
status: Accepted
date: 2026-12-22 19:44
---

# After a round of answers the engine guesses again by itself

Since [0116](0116-meetings-an-answer-names-what-was-played.md) an answer confirms only the lines that its clip plays. It
is evidence for the next run of the engine, which names the other lines with a percentage. Nothing started that run: the
user had to press the button or run `suggest`.

## Decision

1. **A person's statement about who speaks asks for a run**: an answer to a speaker question, an assignment, a split, a
   confirm or a rejection of a speaker range, another name typed on one, and the Undo of these. A word, a skip and a
   comment do not, and neither does an agent, a rule or the engine itself, so a run never causes a run.
2. **The queue of [0087](0087-meetings-engine-jobs.md) runs it**, with the trigger `answers`. The job is a file, so it
   outlives the process that took the answer. It obeys `engine.onBattery` and waits for a recording like the other
   automatic runs. `engine.afterAnswers` is `guess` (the default) or `off`, global or for one project.
3. **One run for a round.** The job holds `quietUntil`, 60 seconds after the last decision. Each new decision moves it.
   The end of a `listen` round in a terminal, the last open question and the close of the last Meetings window end the
   wait at once.
4. **A new answer during the run puts the job back in the queue.** The run stops, writes nothing, and starts again after
   the next quiet minute. A run that somebody else asked for is not stopped, because an edit makes it plan again. When
   answers came during such a run, one `answers` job follows it.
5. **The run costs nothing.** It reads the kept voices ([0097](0097-meetings-kept-detections.md)), never starts the
   detector, and lets rules read the words also where `words.witness` is `model`. It runs the rules speakers and
   evidence, not terms. When a voice of the recording is not kept, it writes nothing, and the result says so.
6. **A question that somebody may look at stays as it is.** While a `listen` round runs in the meeting or a Meetings
   window is open, an automatic run changes no text, choice or clip of an open question, closes none, and keeps the
   lines it decides. The guess and the percentage of these lines still change. The run asks for this at the moment it
   writes, under the lock of the record, and not at its start: a window that opens in the middle of a run shows the
   question too. The service marks an open window in a file (`window-open.pid`) before it answers the window's
   `subscribe`, because the run is another process.
7. **A line that a person decided never changes.** That is the rule of every run.

A worked example with invented people. Alice and Bob share a microphone. The owner answers three questions in 40 seconds
and closes the round. The job starts then. It compares the voices with the three new lines, and five lines that read
"Bob 45 %" read "Alice 80 %". The owner did not press anything.

## Why 60 seconds

In the journals of the owner's store, 130 gaps between two decisions of a person in one meeting are shorter than ten
minutes. Half are under 8 seconds, 86 % under 30, 93 % under 60 and 95 % under 90. A clip plays 30 seconds at most, so a
minute also covers one that is played twice. The number is no setting: a value that is too short costs one stopped run,
and one that is too long costs the wait.

## Measured

On a copy of a long meeting (more than two hours of sound) whose voices were kept, with three answers in each round:

- With the service: 134 seconds from the last answer to the new names. 60 are the wait and 74 the run.
- The worker alone used 113 to 147 seconds of CPU. Most of it is the decode of the sound.
- A round that agreed with the guesses of the engine changed no name and no percentage. A round that contradicted them
  gave 2 lines another name, 12 another percentage and 2 a first guess. No line that a person had decided changed.

## Before this decision

A `suggest` during a round could withdraw the question on the screen. The answer to it was then dropped without a word.
Point 6 repairs it for the automatic runs. A run that a person starts still refreshes the questions.

## Rejected

- **A run for each answer.** It would run up to 40 times in a round, and each run would find the next answer in its way.
- **A timer in the process that took the answer.** It dies with a `listen --answer` that ends after one answer.
- **To hear a recording that is not kept.** That takes minutes of CPU, and nobody asked for it.
- **To write what a run without the voices finds.** It would replace names that rest on the sound with weaker ones.
- **To let the window say which question is on the screen.** It needs a new call and a new state in every window. The
  open window is enough to know.

## Consequences

- A recording that no run heard since 0097 gets no new names from its answers, until one full run hears it.
- With an open window a question whose answer became clear stays open until a later run without the window, or until
  the user answers it.
- With `words.witness: model`, a name that the model gave can change to what the rules say.

## An answer that was taken back leaves no trace (2026-12-26 04:16)

An answer, its run, the Undo and the next run left 107 of 242 lines of one meeting different from two runs without an
answer (16 lines differ from the start in both plain runs). Three things of the first run stayed:

1. **Undo took a lent guess back field by field.** The run had raised "Alice 67 %" to 95 %, for reasons that belong to
   Alice. The Undo put "Bob" back and kept the 95 %. A guess is one value now: the name, the percentage, the rules and the
   evidence go back together, and so does a piece that the answer cut from a range.
2. **A guess with a second reason counted as an independent finding in the next run**, for or against the new name. The run
   reads every reason again, so an earlier guess of a whole voice says nothing any more.
3. **A guess of an earlier run kept the name of the source from standing.** It is set aside when the run of today does not
   doubt that name.

On the same meeting 0 lines differ now.
