---
status: Accepted
date: 2026-12-31 22:15
---

# A model reads only the chats that the owner named, and what it did not read waits

A meeting summary, a merge request and a mail say by themselves whether they are work of the owner. A chat message does
not: "could you look at the login by Friday" has no field for it, and a fixed rule cannot tell it from a normal question.
The owner said that a model may read the chats that he names, on the AI accounts and the ai-proxy that GenesisTools has.

## Decision

1. **A source says `maybe`, and one judge decides.** A source with `judge` gives such findings; the engine asks about a whole
   page in one call (`src/utils/work/integrations/judge.ts`). The answer is closed: for each line yes or no, a title and a
   day. The model has no tool, and a line can make one spotted item or none.
2. **The compiler keeps personal sources out.** A `personal` source has no `maybe` and no `judge`, and `defineIntegration`
   throws when a cast adds one.
3. **Only named chats are opened.** Of every other chat the reader gives the name and nothing else. Two chats with the same
   name get a different end, so a yes for one never opens the other.
4. **The account is the owner's choice.** The AI account question asks him before the first read. A default that he set
   for the app `work-intake` comes before it, and any model reference works there, also one of the ai-proxy.
5. **A limit of a day** (40 calls, a setting). A call is counted before it leaves, and given back when nothing was sent.
6. **What was not read waits, alone.** Without a yes, over the limit or after an error the cursor stays before the first
   such line, and the next run asks about it again. What the page holds for certain is filed at once. Only lines whose
   answer came and did not read are passed over, after two runs, and they are counted; a lost network never counts.
7. **A dry run asks no model.** It counts the lines that one would read.
8. **A reply in the chat ends no item.** "I will look tomorrow" is a reply too.

## Considered and rejected

- Only the lines that mention the owner, with no model: no text leaves the Mac, and a request without a mention is lost.
  The setting `lines: "to-me"` keeps that choice for groups, with the model.
- A model on this Mac: it loads the Mac, and its Czech was not measured.
- Keeping the answers of the model: after a change of the settings the lines are read again, which costs calls and never
  a second item, because the origin key is known.
- An item for a promise that somebody made to the owner: nobody asked for it yet, and it would double the triage.
