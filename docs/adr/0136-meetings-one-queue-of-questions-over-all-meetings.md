---
status: Accepted
date: 2026-12-26 06:13
---

# One queue asks the open speaker questions of all meetings, the widest answer first

`listen <meeting>` asks the questions of one meeting. To know which meeting is worth the next ten minutes, a person had
to open each one. On a copy of the owner's store 59 meetings had 247 open speaker questions about 6,155 open lines, and 25
of these questions were about 4,402 of the lines.

## Decision

`tools meetings queue` prints one list, and `tools meetings listen --queue` asks it.

1. **The order is what an answer reaches.** `settles` counts the open lines that the question decides, and the other open
   lines of the same voice, in every meeting where that voice speaks. Between two equal questions the order is the one of
   `listen` (`questionRank`), then the newer meeting. There is no second score.
2. **A voice of several meetings is one question.** The groups and the meeting that asks are those of ADR 0128. The queue
   reads them afresh, so it does not wait for the next look of the service. Copies of a recording are left out.
3. **`settles` is a reach, not a promise.** An answer confirms the lines that were played (ADR 0116). The other lines of the
   voice get the name as a guess with a percentage, and another meeting compares the voice in its next run and can say no
   (ADR 0123, 0128).
4. **The queue is read, never kept.** It has no file. A reading opens no recording and writes nothing.
5. **A run reads the order once.** Before each question it looks whether the question is still open. Each answer is a
   decision in its own meeting, through the same service door as `listen`, with its own undo token. "Back" undoes the answer
   before, also when that one was in another meeting. The run of the engine after the answers starts when the queue ends.
6. **Who answers is a `QuestionDecider`.** It says with `authority` whose the answers are. For `person` the run refuses to
   start when an agent called it: only a person can say what they heard. For `agent` every answer is saved as an agent's,
   also when a person started the run, so it never teaches a voice and the user has yet to confirm it. The run checks this,
   not the decider, so a new decider cannot forget it. Today the table has one row, `human`. A model gets a row in it.

## Measured

On a copy of the store, 247 questions, 2026-12-26. Reading the queue takes 0.7 to 1 second.

A fake decider answered the first 25 questions with the name that the lines showed, or with the first choice. All 25
answers were saved, in 19 meetings. The queue went from 247 to 225 questions, and the open lines that
its questions are about went from 6,155 to 1,753. Each answer confirmed one line. At once it changed 1 to 97 lines of its meeting: 1 where
the voice already had that name as its guess. The names were not judged by ear, so this counts reach and not correctness.

## Rejected

- **To order by what the engine would do after each possible answer.** It needs a run of the engine for each choice of each
  question, 4 to 31 seconds each.
- **A score of reach, doubt and length together.** `questionRank` weighs these inside a meeting. A second formula would
  order the same two questions in two ways.
- **`listen --queue --answer`.** The order changes with each answer, so an answer to "the first question" can land on
  another one. An answer from the command line names its meeting and its question.
- **A decider that saves its own answers.** Each one would have to know the journal, the undo and the actor.

## Consequences

- A question about one line with a hard name stands at the end, also when that line matters. `listen <meeting>` still asks it.
- A person goes from meeting to meeting, so each question first says its meeting, its project and its reach.
- The Meetings window did not show the queue at first; see the addition below.

## Addition 2026-12-26: the window shows the queue

The service answers `questions.queue`, and the Meetings window lists it under "Open questions": the questions of all
meetings, and under a project the ones that reach a meeting of that project. The command, the REPL and the service read
it through one function (`readQuestionQueue`).

1. **The window opens a question, it does not ask it.** A click shows the meeting at that question, where the controls
   that exist play and answer it. The list stays beside it. A second answer control would be a second way to save.
2. **The words are not the ones of this record.** The window says "Names 214 lines in 3 meetings". The tooltip says that
   only the heard lines get the name and that the others show it as a guess (point 3 of the decision).
3. **The window has no fallback to the command.** Without a service it says so, with "Try again".
4. **A change marks the list as old, and one reading answers all changes before it.** A reading goes through every
   meeting (0.5 seconds for 250 questions), so it waits 0.5 seconds while the list is on screen, 5 seconds when only the
   number is, and for the window while nobody can see it.
5. **The place is a row, not an offset.** The first row on screen stays there while rows above it leave. When it got its
   answer, or moved more than 10 places in the order, the row that took its place holds the list.
6. **A project that no meeting has is a state** (`no-project-meetings`), so the window shows no open question for it.
