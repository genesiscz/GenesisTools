---
status: Accepted
date: 2026-12-29 22:42
---

# A refused batch is repaired in one part

A `genesis_replace` batch is all or nothing. One wrong needle holds back every other edit, and an agent sent the whole batch again:
up to 40 edits and thousands of tokens for a find that was off by one line. The input was saved already, but the answer asked the
agent to edit that file by hand.

## Decision

1. **Each failed part is named by its place in the request**: `[3].ops[1]`, or `[3]` for an edit written flat.
2. **`{ cwd, retry: "<the saved file>", fix: { "[3].ops[1]": { find: "…" } } }` runs the saved batch with those keys changed.** An object sets its
   keys, `null` for a key removes it, `null` for a place drops that edit. The places count as the refusal counted them, whatever is dropped.
3. **The changed input is saved as a new file** when it fails again, so the first one stays as it was.
4. **A refusal shows the lines of the file**, with a mark on each that differs from the needle, and for a text that stands more than once the
   line and the function of each place. The corrected needle can be written from the answer, without a read.
5. The CLI has the same door: `--edits <file> --fix <file|->`. It also takes the whole input object of the tool, so one text works at both.

## Considered

- **Write the edits that fit and report the rest.** Rejected as before: a half-applied change is the state nobody planned for. `--partial` stays
  for a caller that asks for it.
- **A server-side set of open edits with ids.** Rejected: it needs a store with a lifetime, and the saved file does the same.
- **Correct the needle by itself when the nearest text is close.** Rejected except for white space (ADR 0162): a guess that looks right
  costs more than a refusal.
