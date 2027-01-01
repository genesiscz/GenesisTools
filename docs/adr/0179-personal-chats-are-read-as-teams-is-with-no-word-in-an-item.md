---
status: Accepted
date: 2027-01-01 06:47
---

# Personal chats are read as Teams is, with no quote of a message in an item

The owner wants iMessage and personal Telegram to file his promises and the things that people ask of him. A chat has no
field for a task, so the work is the one of Teams (ADR 0176). The words are private, so the rules of a personal source
(ADR 0178, point 5) hold too.

## Decision

1. **One shared core for chats** (`src/work/integrations/chats.ts`): who speaks to whom, the lines before and after, the
   question, the page of one read. A chat integration brings a reader of its own copy and one row in the table.
2. **Only named chats are opened, and only while a model reads.** A look counts the lines and selects no text. With no
   model the saved position stays, so the lines wait.
3. **An item holds no quote of a message.** The model writes the title in words of its own, so the item says what the
   task is. A title that repeats four words of the message in a row, or a shorter one that stands in it as a whole, is
   not taken, and the name of the chat stands instead. The title still says what somebody wrote in private: it is in the
   store, in the context of agents and in every list, and the owner knows that before he names a chat.
4. **The position is a row and what stood there.** A row id alone is no position after another database came back: the
   reader then starts at the first day, and the origin key stops a second item.
5. **Telegram goes to the network only for a run in which a model reads**, and syncs only the named chats. Its local
   history is opened read-only, because opening the store of the tool migrates it, which a look must not do.
6. **No link.** An item takes a web address only, and neither app has one for a private chat.

## Considered and rejected

- A link of the app scheme (`imessage:`, `tg://`) in the item: the shape of an origin refuses it, and the finding would
  be dropped.
- The text of the message as a quote: it would stand in the store, in agent context and in every list.
- The phone number in the origin key: the id of the message is unique by itself.
