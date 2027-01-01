---
status: Accepted
date: 2026-12-31 23:45
---

# Each integration names who reads for it, and a reader that costs money only when the choice says so

The owner gets hundreds of mails a day, and two to four of them need him. A rule cannot find them: over 14 days the fixed rule
"a person that he knows waits for an answer" found one mail of 3,000. He asked for a model there, for one setting that every
integration has (his AI accounts, the ai-proxy, or Jev), and for a default that never spends money: subscriptions only.

## Decision

1. **One shape for all** (`ai` in the section of an integration): `reader`, `callsPerDay`, `about`, `notes`. The reader is a union by
   the place where it bills: `off`, `account`, `proxy`, `jev`. A new place is one file and one row in
   `src/work/integrations/readers/`. An integration only says what a model does for it (`reads.ai`) and never which one.
2. **Money needs its own word.** A reader that costs money for each call is refused before anything is sent, unless the saved
   choice carries `paid: true`. There is no fallback from a subscription to it. The ai-proxy hides who pays, so its route is
   looked up for each call, and an unknown provider counts as paid.
3. **The question about the account is asked for each integration.** A yes for the chats is no yes for the mail.
4. **A model decides only what the source cannot.** `maybe` findings are its own. What a tracker or a summary says for
   certain stays an item whatever the model says; it only adds the day and the urgency, and never waits for it. Urgent is
   `high`, because `critical` rings and only a person says it.
5. **A personal source may have a reader** (this replaces point 2 of 0176). It still reads only named scopes, puts no quote
   in an item, and opens a text only while a model reads: not for a look, and not for an account that nobody named.
6. **Mail goes through rules first**, each one counted: of about 214 mails a day some 55 are left, which is one short call an hour.
7. **What the owner dropped teaches the source.** It gets the outcome of its earlier finds, the open ones too. Mail stops
   reading a sender after three dropped finds and no kept one, and reads the same subject of a machine once while the item
   of the first one stands. Nothing is learned that he cannot see as a count.
8. **The reader knows the day and the owner.** Each call says today's date, or a bill of last month reads as due. It also
   carries his notes about himself (`tools brain notes`), on by default, because they say who he is and what he works on. The
   note on how he writes stays out: it says nothing about what matters. A note that does not read stops no call.

## Considered and rejected

- A default model for the app `work-intake` in the AI config: one choice for all integrations, and nothing there says that a
  model costs money.
- A list of senders that are important: the mails that matter come from new senders too.
- The categories of Mail alone: more than half of the mails have none.
- A model on this Mac: it loads the Mac, and its Czech was not measured.
- Training a filter from his kept and dropped items: too few of them, and he could not see why a mail is gone.
