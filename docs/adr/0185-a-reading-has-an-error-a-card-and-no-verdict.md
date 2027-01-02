---
status: Accepted
date: 2027-01-01 20:25
---

# A reading has an error, a card and no verdict

A video can be measured: a pitch, a pause, the tilt of a head, the fall of a thing. Tools that do this for a speaker
mostly print a score for lies. Research does not carry one: the largest review finds silent pauses at d = 0.01, looking
away at 0.03 and blinks at 0.07, and people judge lies at 54% where 50% is chance.

## Decision

1. **One form for every measured value** (`src/utils/video/measure`): a value with an error, or "inconclusive" with its reason.
   The types have no path to a value without an error, or without a sentence that says why there is none.
2. **The list of quantities is closed** (`QUANTITIES`). It has no lie, no emotion, no pulse and no stress, so nothing can
   save one. A new quantity is a change of that table and of this decision. The lie meter of ADR 0186 is computed from
   readings and is none itself.
3. **No detector exists without a card** (`science/cards.json`): what the thing shows, what it does not show, how strong the
   evidence is, which popular belief is wrong, the everyday causes, and the sources with a quote. `detector()` does not
   compile without the id of a card. Beliefs that we never measure have cards too.
4. **The comparison is "this speaker's other moments"**, without the judged one, and it says whether it is fair
   (`fairness.ts`): code answers what it can, and the rest stays open until a reader answers.
5. **A peak is counted against chance** (`chance.ts`). Many windows make peaks by themselves, so "stands out" depends on how
   many were compared and on how many values the usual rests on.
6. **A detector gets only what it declared.** The same declaration is the preflight and the list of sensors to run.

Main disadvantage: every new detector costs a card with read sources before it can run, and most answers are careful.

## Considered

- **A type for each product** (a speaker, a fall). Rejected: the window, the film and the JSON would each have two branches.
- **The psychology in the texts of the window.** Rejected: a detector could ship without it, and the terminal would not say it.
- **A fixed limit of 3.5 steps for a peak.** Rejected: against 20 values noise alone passes it in 1 of 100 windows.
