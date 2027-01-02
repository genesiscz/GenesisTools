---
status: Accepted
date: 2027-01-01 08:08
---

# A judged find can wait for somebody, and a setting can keep the day when it was turned on

Mail reads the mails that the owner sent, when he turns that on. A sent mail can hold a promise, which is a task, or a
question, whose answer he waits for. Only a model can tell them apart. The mails that he sent before he turned it on
must not be read. The intake engine had no word for either, and it must stay free of anything about mail.

## Decision

1. **A `maybe` finding can carry `waiting`**: who is waited for, the id of that item and its watch. A source sets it
   for words that the owner wrote himself. When the model says that he waits, the item is this one. Its own id lets one
   wait hold several lines of one thread.
2. **A reader's answer has a required field `waits`.** A strict provider takes a schema only when each field is required.
3. **An integration can have `stamp(settings, today)`**: it gives the settings as they are written after a change. Mail
   keeps `sentSince` with it, and drops it when the setting goes off.

## Considered and rejected

- The existing `reply` field ("an answer is all that it needs") as the sign of a wait: a promise to answer has it too,
  and it would become a wait for the other person.
- Two questions to the model, one for each kind: twice the calls of a day for the same rows.
- An optional `waits`: the schema that goes to a provider lists only required fields, and a strict one refuses it.
- The day in the saved position of a read: a change of the settings clears the position, and a reader that still waits for
  a yes saves none, so the day would move or be lost.
- A date field of its own in the section of each integration: an older build refuses a section with an unknown key.

## Consequences

Every reader must answer `waits`. A reader that only says yes or no answers false, so with it a question of the owner
becomes a task. A chat integration can set `waiting` on the owner's own lines without a change of the engine.
