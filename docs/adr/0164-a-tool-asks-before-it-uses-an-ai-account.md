---
status: Accepted
date: 2026-12-30 03:14
---

# A tool asks before it uses an AI account, and the yes holds for one kind of work

Tools of this repository can do work on the Claude subscriptions of their owner. Clips took one saved account without a
word. The owner wants to be asked, to choose the accounts and how long his yes holds, and to see afterwards which tool used
what.

## Evidence

- The owner of this design has 13 subscriptions on one Mac. In one read, 4 were free, 4 were at their weekly limit and 5 had
  an expired plan. A single saved account is often the wrong one.
- Before this change a saved login was opened to read its limits before anybody had said yes. On a Mac with a locked vault
  that raised the vault's own window first.
- The window, the queue, the notification, the late answer and the terminal form of a question were there already
  (`person.request`).

## Decision

1. **One door.** A tool names its kinds of work as constants (`AiUse`) and calls `openAiUse`. It gives back a session that
   runs one account after the other, or stops with a reason. No tool binds an account by itself.
2. **A yes holds for one kind of work of one tool**, for certain accounts and for a time: once, some hours, until midnight, some days or always.
   Titles for a clip and five hours of reading are different things to say yes to.
   A run that is open reads the answers again before each call. When the yes has ended or was taken back, it asks again; a
   call that already runs may end. A money account stops near its cap, because the price of a call is a guess until it ends.
3. **Nothing is opened before the yes.** The question shows the written limits with their age. A fresh read and the login
   come after it, and only for the accounts that were ticked.
4. **An account that cannot work is never offered as free**: at its limit it says until when, an expired plan or a dead
   login cannot be ticked.
5. **The question is the general one with three more fields** (rows with a state, a choice of how long, a picture), not a
   window of its own. An agent and a job of the background ask in the same way, and a background question stays behind.
6. **Every call says what it was for** in the call log, so `tools ai usage calls` and the hub can add up by tool, kind of
   work and account.

Main disadvantage: at most four questions for clips where one could do, and a job of the night waits until somebody answers.

## Considered

- **One yes for the whole tool.** Rejected: "always" for a script on Monday would let a stream of five hours be read on
  Tuesday night without a word.
- **A method and a window of their own in the app.** Rejected: all parts of a question would be built a second time.
- **Take the emptiest account without a question.** Rejected by the owner.
