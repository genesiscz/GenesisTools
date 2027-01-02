---
status: Accepted
date: 2026-12-29 22:42
---

# A find that differs only in white space is taken, with a warning

A formatter breaks or joins a line after an edit, and the next batch of the same agent is refused although its text is right. In one
build that was 28 of 156 failed calls, and the tool had found the place each time.

## Decision

1. **The exact text is tried first.** Only when it is missing, and exactly one place of the file holds the same characters once all
   white space is removed, that place is taken, and only when its tokens are the same too. Two such places are refused, also when only one of
   them has the same tokens (`a b` beside `ab`). An operator of several characters is one token: `a++ + b` is not `a + ++b`.
2. **The run says so where it is seen**: a warning that starts with ⚠️ and names the lines, first in the list, and a mark on the `wrote` line of
   the file.
3. **White space that means something stays exact**: Python, YAML, Make files and other indentation languages, patches and tables, the
   text inside of strings and quotes (also when the quotes stand outside of the find), and the line end that closes a line comment.
   `"a b"` is not `"ab"`: the words have to be the same words. In prose a line end inside of a quotation is a reflow.
4. **The new text takes the indentation of the place.**
5. It holds for a plain edit of one place. A count, an `optional` op, a delete of whole lines and `at` mean the exact text.

## Considered

- **Accept a trailing comma or other quotes too**, which a formatter also changes. Rejected for now: the owner asked for white space only, and
  the refusal shows the real lines (ADR 0161).
- **Keep `kind: "fuzzy"` as the only way.** Rejected: it has to be chosen before the miss, so nobody chose it.
