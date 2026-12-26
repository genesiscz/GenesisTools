---
status: Accepted
date: 2026-12-22 18:40
---

# A name that an agent confirmed from the voice is open again when a sample behind it is lost

Agents confirmed 902 names that the voice comparison had suggested. A confirmed name is a fact for every reader: it
shows plain, and no guess run touches it. Then the owner listened, and most samples of four of these people were of
somebody else. The correction of a sample retired the open suggestions and left the confirmed names, 680 of them for
these four people.

## Decision

1. **Such a confirm is a guess.** It counts as one when an agent confirmed the name that the voice gave, and no other
   rule, finding or statement is behind it. A name that a person confirmed, also through an agent, never changes.
2. **When a sample of that person is rejected, moved or deleted, the name is a suggestion again.** It shows as a guess
   with its percentage, and the next guess run replaces it with its own finding. The range keeps its id, and the Undo of
   the correction confirms it again.
3. **The person and the time decide which names.** A range does not say which samples named it. It is affected when the
   sample was the person's before the confirm, and was refused after it.
4. **A speaking mark of the call keeps the name**: the call showed that person, and nobody for longer, for at least half
   of the line. A name that is lit for more than 80 % of the meeting is a stuck mark and proves nothing.
5. **A new name for a voice opens nothing.** The voice stays the same person's.
6. **`voices recheck` does the same for the past.** It previews, `--apply` writes after a backup, and `voices undo`
   takes its token. An agent may run it, because it only takes back what agents said.

7. **An answer that is taken back counts as a lost sample** (added 2026-12-22): its Undo, or another answer to the same
   question, removes the samples that it gave. `voices recheck` does not see such an Undo from before this item, because the
   library keeps no record of it.

A worked example with invented people. An agent confirms 40 lines as Alice from the voice. Later the owner plays a
sample of Alice and hears Bob. The rejection lists the 40 lines. On 9 the call lit Alice, so 31 are suggestions again. The
next run compares them with the samples that are left.

## Rejected

- **Write the ids of the samples into each range.** It would open fewer names. But a comparison uses the mean of 10 to
  30 samples in several ways (a line, a voice of the recording, a label), so each range would hold dozens of ids of about
  70 bytes, and a record has thousands of ranges. It would also not help with the names of the past.
- **Forbid an agent to confirm from the voice alone.** That is a wider change of what agents do in a meeting, and it
  repairs nothing.
- **Delete the range, as for a suggestion.** The line would lose the name with no trace until the next run, and the Undo
  would have nothing to give back in place.

## Consequences

- The rule opens too many names rather than too few: one lost sample of thirty opens every name of that person from the
  time before.
- A line whose source label already names the person still shows that name. The label is the source's own statement, and
  this decision says nothing about it.
- Added 2026-12-26 04:55: a lost sample is no longer the only event that opens such a name. A sure whole voice that names
  somebody else opens it too (ADR 0132).
