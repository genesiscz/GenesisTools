---
status: Accepted
date: 2026-12-29 16:41
---

# X is read through a ladder of drivers that say what they can give, and the answers are merged

The owner asked for one tool that takes a link to an X post and gives the post with its parents, its quote, its replies
and its video, from a shell, over MCP and in the REPL, with several "drivers" behind it. He then asked that it survives a
rate limit of one source by going on with the others, and that many reads open tabs and not browsers.

## Evidence

Measured on 2026-12-29 with public posts, one of them with 849 replies and a video of 38 minutes:

- FxTwitter's API gave the parents, the quote, 50 replies a page and a cursor. 60 requests in 3 s were all answered; it
  documents 1,000 a minute for one address. Its search and its lists of a profile did not work that day.
- X's own GraphQL API answers a guest without a browser and without the transaction header that its page sends. It gives
  the post, its parents and about 7 replies, with no further page. Its header names 300 reads per window.
- vxTwitter gives one post with its media and its quote. It answers a plain client and blocks one that calls itself a
  browser.
- X's syndication address, which `tools transcribe` used, answers 403. Eight public Nitter mirrors were closed or behind
  a bot check.
- X's own page in a headless browser got the same data as the guest request.
- Ten posts read by five processes at once used one browser and ten tabs, and the browser was gone afterwards.

## Decision

1. **A driver declares what it gives** (`text`, `post`, `first-replies`, `all-replies`), who it reads as (`anonymous` or
   `account`) and its budget (`src/utils/x/drivers/define.ts`). The table's key order is the order of asking.
2. **The reader asks a driver only while it can add something that is missing**, and merges what they give. The answer
   names its drivers, the ones it passed with the reason and the command that opens them, and whether replies are missing. A driver that gives every reply but was stopped
   early counts as one that gives the first ones, so the next one of its kind is still asked.
3. **Budgets and cooldowns are in one SQLite file for the whole Mac.** A driver that is used up or was refused is passed at
   once. A refusal rests it until the time the source named (at most a day), else one minute that doubles up to 15. A caller
   that only asks (the driver list, the price of a transcription) gets a copy in memory and writes nothing.
4. **A refusal is never worked around.** No new guest token is made to get past a limit; the other drivers are for that.
5. **One headless browser per kind for the whole Mac**, on a kept profile. Processes join it under a lock and open tabs; the
   last one closes it. The user's own browser only ever gets background tabs, which are closed again.
6. **X's page signs its own requests.** The browser drivers read what the page receives. No cookie leaves the browser.
7. **Drivers with an account** read at most 60 pages per 15 minutes together and can be switched off for a call.
8. **More at a price needs a yes.** X gives a guest the first replies only, but opens each reply as a conversation of its own:
   15 replies for 6 requests on a post where the plain read gave 1. A driver names the most extra requests of such a deep read
   (`deepRequests`) and never exceeds it. The read first answers with that number and with what is left, sends nothing, and
   tells an agent to ask the user. The owner asked for this: the free requests are shared by every read of the computer.
9. **The parts that need no browser are in `src/utils/x/`**, so `tools transcribe` reads X through them too.

Main disadvantage: three of the eight drivers depend on things that change without notice: two free services run by
volunteers, and the query ids of X's web client. The ids are looked up again when X drops them, from a public list that a
bot refreshes daily; when that list goes away, the ids need an edit in `guest-queries.ts`.

A post is called gone when two sources say so and one of them can tell a private post from none (FxTwitter and X's own
API can, vxTwitter and the embed door cannot). Otherwise the drivers with an account are still asked.

## Considered

- **Each driver answers the whole question and the first success wins.** Rejected: after a limit at FxTwitter the answer
  would silently shrink from 50 replies to 7.
- **`defineAction` with its `native` and `fallback` ways.** Rejected: it stops at the first way that runs, and its closed
  list of reasons is about the app and its grants.
- **X's official API.** Left out: it costs $0.005 for each post read, so 40 replies cost $0.20. A `defineDriver` and one
  table entry would add it.
- **A library with the cookies of an account (twscrape, Rettiwt).** Rejected: the cookies would leave the browser, and a
  program that signs its own requests as the user is what X looks for.
- **A private window of the running browser when it has no debug port.** Not possible: the port is read at the start only.
- **A new throwaway profile per read.** Rejected: ten agents would start ten browsers.