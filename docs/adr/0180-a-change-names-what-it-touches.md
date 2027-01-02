---
status: Accepted
date: 2027-01-01 07:40
---

# A change names what it touches, and a page reads again only that

Every write marked every cached answer of the work web as stale. One comment read 15 answers again on a list page, in
each open tab. The journal knows the item and the kind of each change, so it can say more.

## Decision

1. **A change has subjects**: one of eight names (`items`, `tree`, `order`, `comments`, `log`, `pairings`, `watches`,
   `pointers`), with its project. One exhaustive table maps each kind of change to them (`store/subjects.ts`), so a new
   kind does not compile until somebody says what it touches.
2. **A read says which subjects it shows**, in a second exhaustive table in the web (`ui/lib/subjects.ts`), with the
   project that its params hold it to.
3. **When in doubt, read.** A reply with no receipt, a failed write, a gap in the stream, an older server and an item that
   left its project all mark everything.
4. **The same words travel both ways**: in the receipt of a write for the tab that made it, and in the change stream for
   every other tab.
5. **A watch is compared, not journaled.** It is no change of the item, so the feed compares the small table of watches
   once a second and names only that subject.

## Considered and rejected

- Item ids alone: a list does not know which ids it would hold after the change, so it must read again anyway.
- A version number for each project: it says that something changed and not what, and most pages show one project.
- A journal entry for a watch: every reader of the journal would then see a change that no person made to the item.
