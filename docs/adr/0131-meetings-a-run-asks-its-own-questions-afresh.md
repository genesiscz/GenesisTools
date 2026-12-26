---
status: Accepted
date: 2026-12-26 04:29
---

# A run asks its own questions afresh, and an agreeing agent does not own a finding

Every run of the engine adds the questions that its evidence leaves open. It closed an older question only when a rule
for that kind said so, and it never asked a question that the meeting already had, whatever had closed it. Over many
versions of the engine this left three defects, measured on 78 meetings on 2026-12-26:

- 168 of 237 open speaker questions came from older runs. A fresh run would not ask them. Twenty of them had one name to
  choose, and 68 asked about lines that already had a sure name.
- A question about a whole voice that a run had closed itself could not come back. Twelve voices with a minute of speech
  or more had no name and no question.
- Open questions about single lines and words count under the meeting's limit. In six meetings they held every place, so
  no further question about a whole voice could be asked there.

## Decision

In the modes that rank questions by consequence (`ReviewPolicy.material`), a run first closes the open questions about
single lines that only rules made (`setAsideLineQuestions`). Then it asks what its evidence leaves open, under the
limit. A question that it finds again keeps its id and its age (`ProposalReconciler.ask`). These stay open: a question
that a person or an agent wrote, one with a comment, one about a whole voice, an answer or a microphone (each has its
own refresh), and one whose range another question already asked about.

A question that a run closed is not a decision (`closedByRun`). An answered or skipped question is one, and it never
comes back by itself.

A question about a whole voice takes its place only from other questions about whole voices. The limit for all other
questions still counts everything that is open.

A guess or a question whose label has no line at its time any more closes (`retireGoneLines`): an answer to it would
change nothing.

## An agreeing agent does not own the finding

When a stored range of an agent agreed with the voice of a line, the finding took the rule `agent` too. Everything that
holds this rule counts as stated by the agent: no later run changes it, and a guess stays under the apply threshold. So
an agreement took a voice from 97 % to 69 % and froze it there, on 1,370 lines of nine meetings. A finding now keeps the
rules that made it. The agent's own range stays beside it and is counted there. A run gives back the findings that an
earlier run marked (`releaseAgreedFindings`); the first rule of an item says who made it.

## Rejected

- Closing leftovers once, with a repair of the store. The next change of the rules leaves new ones.
- A separate list of the questions of a run. The items are the only store of questions, with their ids, answers and
  journal entries.
