---
status: Accepted
date: 2026-12-31 19:08
---

# An outside tool is defined once, and what it finds is filed as a spotted item, each fact once for ever

Work that other tools know about (the next steps of a recorded meeting, a message with a request, an issue assigned to
the owner) reached `tools work` only when somebody typed it. Each new source would have written its own dedupe, its own
saved position and its own daemon task, and the first connector showed what that costs. This record is about how a source
is described, what makes a fact the same fact, and what may leave the Mac.

## Decision

1. **`defineIntegration` describes one outside tool.** Its halves are optional: `reads` (what it brings in), `evidence`
   (what shows that an item is done), `connector` (its two-way half) and `actions` (what it may do outside). An author
   writes one folder under `src/work/integrations/` and one row in its table. `Connector` does not change. `reads` and
   `evidence` run today; the other two are types that the first integration that needs them turns on.
2. **A source reads and finds, the engine does the rest.** `read` answers a page of things in the order in which this Mac
   received them, each with the cursor after it. `find` is pure. The engine owns the scopes, the first day, the dedupe, the
   write and the saved position. Each page is filed in one transaction and the position moves after it, so a crash reads that
   page again, knows every key of it, and files nothing twice and loses nothing.
3. **`fields.origin.key` is unique in the store for ever**, through a unique index, also for a dropped item. The key names
   the fact by the id of its source (the recording, not our record of it). A recording that was joined from others keeps their
   keys too, so a part that is read later makes no second item, and a second sighting gives a known item the names that
   nobody holds yet. No caller can write an origin.
4. **An item keeps the words of its origin** (label, picture, person, place, time). A row needs no table of integrations, and
   it keeps its line after an integration is gone. Until the owner accepts the item its title is outside text, in every
   state. The sender, the place and the quote stay outside text after the accept. Every text that an agent reads says so.
5. **An item that an integration filed never goes outside before somebody accepted it**, in any state, and an item that was
   dropped before it was ever sent stays here, whoever filed it. The push plan asks the journal, not the state, and a state that
   a connector wrote is nobody's accept. Such an item is not paired before the accept. To claim or reopen it is the accept.
   For the accept a session is a lead only through a place that an owner gave the item: two ids, or a write without an id,
   would else be enough. What names an item that stays here, as its parent or by a link, goes out without it, and is sent
   again when that item goes out.
6. **Privacy is in the type.** A `personal` source reads only the scopes that the owner named, and it cannot hand a fact to a
   model: such a definition does not compile. Meetings are personal. A tracker is asked only for the named places too: the
   query itself is limited, and only a look (a dry run, or a run with no named place) asks for the whole list.
7. **"Cannot read" is never "nothing new".** A source without its grant answers `blocked` with the reason and the fix. What is
   read and not filed is counted by its reason, also a thing that does not parse. Any other error fails the run, the position
   stays, and the next run reads the same thing again.
8. **The setup is a file of its own**, `work/integrations.json`, because an older build deletes a key of `work/config.json` that
   it does not know. Everything is off until the owner turns it on: an agent names what may be read only with the owner's words,
   and the file keeps them. One that is off opens nothing, also in a dry run.
9. **Evidence is a trigger, and the event is the proof.** A finding may name what will show that it is done: a trigger kind of
   `src/work/triggers/`, a page and an event. The intake arms that trigger on the new item, so there is no second engine that
   polls. Its effect `finish` ends the item with "auto: <the event>" as the proof. It asks the same role rule and the same
   close check as a finish by a session: where a person must judge, the item waits as `fixed`. The trigger is gone when it
   fired, so the undo is one `reopen` and nothing closes the item again. Evidence is no accept: the item stays on this Mac.
   The trigger that the intake armed waits while its integration is off.

Main disadvantage: the words of a meeting step are its identity, so a step that the recording app words again becomes a
second item (4 of 336 in the records of one Mac).

Known limit: a build from before this record does not know the rule of decision 5. On the same store it sends an item that
nobody accepted, and its `add` keeps an origin that a caller wrote. So an integration is turned on only after every checkout
that writes to the store has this code.

## Considered

- **A source as a kind of `Connector`.** Rejected: a connector keeps two sides equal, so a corrected title would be drift
  against a meeting that cannot change.
- **Pair an item with its ticket when it is filed.** Rejected: a drop here would then change the ticket.
- **Hold back by state alone** (nothing `spotted` goes out). Rejected: it misses an item that an agent fixed before anybody
  accepted it, and follow-ups that a session files are meant to go out.
- **Let the next read of the source end the item** (the review is no longer in the list, so it is done). Rejected: a list that
  is cut, a changed scope or a lost grant would look the same as "done".
- **Rules or a model over the transcript.** Rejected for now: 13 of 37 hits of the rules were real promises, and the
  summary holds the next steps already.
- **The line or the second of a transcript as the key.** Rejected: 0 of 26 and 10 of 26 of them survived a second
  transcription.
