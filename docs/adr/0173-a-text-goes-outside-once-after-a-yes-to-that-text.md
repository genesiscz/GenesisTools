---
status: Accepted
date: 2026-12-31 21:00
---

# A text goes outside once, after a yes to that exact text

The owner wants to answer in GitHub, GitLab and Azure DevOps from the item that came from there, and he wants agents to do
it too. Other people read such a comment, and nobody can take it back for them. A connector sends the state of
an item by itself (0086); a text in his name is another thing.

## Decision

1. **One door sends.** An integration names its outside actions beside its reads (`actions` of `defineIntegration`), and
   only `outbox.ts` runs one. The first action is `comment`, one implementation of the rules for three tools.
2. **A level for each action**, in the section of the integration: `ask` (also when nothing is written), `allow`, `off`. An
   agent changes a level only with the owner's words. The level is read again right before the send, so what was turned
   off after the yes sends nothing.
3. **The yes is read from the request journal of the person area**, never from a caller. It counts only when a window showed
   the request, and only for the text, the title and the buttons that the window showed. A click on the notification or
   "handled" in a list is no yes. What the owner types himself needs no second yes.
4. **The row comes before the send.** Its id is a hash of the tool, the action, the item and the text, so a repeat is the same
   row. The row goes to `sending` in one statement before the request leaves, and the text leaves the store with that step.
5. **An unknown result is never sent again.** A 4xx says that the server took nothing, so that text can be sent again. A
   time-out, a lost connection or a 5xx leaves the row in `sending` with the reason, and a person looks. What fails before
   the request, such as settings, a config file or a sign-in, is known to have sent nothing.
6. **A sandbox home sends nothing**, also not for the owner.

## Considered and rejected

- A preview in the chat with `--confirmed`: the agent that wants to send would also say that the owner agreed.
- Sending again after a 5xx: GitLab can store a note and still answer 502, and people then read it twice.
- Drafts that wait in the item: a text of the owner to a client would stay in the store and in every backup of it.
- An accept or a close that writes a comment by itself: the state goes through the connectors, and words are his.
