---
status: Accepted
date: 2027-01-01 18:57
---

# The log of what the AI accounts did is joined when it is read, and has no store of its own

The work page needs one list of every AI run: an integration that let a model read, an agent that worked on an item, a
text that a model wrote, and the calls of other tools. Each row names the account, the model, the tokens, the price, the
time, how it ended, and the items that came out. Three places already hold parts of this: the call log of the AI layer
(`recordUsage`), the store of the agents' usage events (ADR 0167), and the journal of the work store.

## Decision

1. **`aiUsage` joins the three on each read** (`src/utils/work/ai-usage/`). A caller of a model adds what the call was for
   to its row: the kind of work, one id for the run, one sentence and the items.
2. **An agent is one run for each session and day**, and only when it touched an item. Its tokens are everything that
   the session used on that day, because nothing says which part was for the item. The page says so.
3. **Two prices that are never added.** `listUsd` is the list price of what a subscription covers, and nobody was
   charged it. `paidUsd` is real money. A call with no known price counts in neither and is counted by itself.
4. **The sums come as cells** (time, source, account, model), and the page builds each graph and filter from them. So a
   change of a filter needs no second read of the sums.
5. **A stop of an integration is a row** (`intake_stops`): since when, why, and what repairs it. It is the one new table,
   because the state of an integration holds only the last run.
6. **A call that broke is a row with no tokens** and a short reason from a fixed list. The words of a provider are never
   kept, because they can quote the text that was sent.

## Considered and rejected

- **A table of AI runs, written by each caller.** It would be a second truth beside the call log, empty for everything
  before today, and each new tool would have to remember to write it.
- **The sum of both prices as "cost".** A month on subscriptions would read as thousands of dollars that nobody paid.
- **The share of an agent's tokens that belongs to an item.** It can only be guessed.
- **The calls that go through the proxy of this Mac as rows of their own.** The transcript of the same session holds
  them already, so they would count twice.

## Consequences

A read takes 1 to 4 seconds on a store with 1,000 runs in 90 days, so the page reads again every two minutes and not
after each change. A tool that gives no reason for its call still shows, under its own name.
