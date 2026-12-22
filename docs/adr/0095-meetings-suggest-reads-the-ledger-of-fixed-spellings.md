---
status: Accepted
date: 2026-12-22
---

# Suggest reads the ledger of fixed spellings, and one confirmation only proposes

A spelling that a person fixed everywhere in one meeting came back wrong in the next one. The ledger of confirmed
terms (`corrections.jsonl`) was read only by `tools meetings dictionary suggest`, which a person runs by hand and
which needs two confirmations.

## Decision

1. **`suggest` reads the ledger for the meeting's project** (`taughtSpellings`), and only spellings that the
   transcript says. A meeting with no project reads nothing.
2. **The tier is the tier of the other term rules.** One confirmation gives a proposal at 0.65, which is under
   `terms.applyAbove`. Two confirmations, or one by a person, give 0.95.
3. **The word check still guards.** A proposal stays review-only when there is no word check, when every heard word
   is a known word, when the heard word is in the vocabulary, or when the ledger disagrees with itself.
4. **A pair that a person rejected in any meeting of the project is not proposed again.**
5. **A fix that belongs to its own sentence waits for a second meeting.** When both spellings are dictionary words in
   lower case ("form", "from"), or two forms of the same word, one confirmation proposes nothing. Accents only, and a
   fix to a term or an acronym, still propose.
6. **A setting turns it off**: `global.suggest.fixedBefore`, on by default.

## Measured

On the saved records of 2026-12-22, 417 of 419 repeated spellings in 19 later meetings are proposed and none is
applied by itself, because no pair had a second confirmation or one by a person. A reading of each sentence found 27
wrong proposals and 4 unsure ones. This is one reader's judgement, not ear truth.

25 of the 27 wrong ones came from three pairs of the kind in point 5. Counted once for each pair and meeting, the
ledger gives 177 proposals from 64 pairs: point 5 leaves out 19 proposals from exactly these 3 pairs. In a few of
their sentences the fix would have been right, and it is no longer proposed there.

## Not taken

- **Copy each confirmed term into the project dictionary.** The dictionary rewrites every match without a question,
  so one wrong confirmation would change every later meeting.
- **Apply after one confirmation.** 27 of 417 occurrences were a right word in its sentence.
