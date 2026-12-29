---
status: Accepted
date: 2026-12-28 06:58
---

# A clip effect is a class with a condition, controls and limits

The director of `tools clips` had 57 effects. Each one was a plain object with a free function `propose(facts, context)`.
The function looked for its moments, chose its own thresholds, limited itself, wrote the reason and made the operations
of the editor. So nobody could ask why an effect did not come, a person could change nothing after he had seen it, and
the numbers that say how calm a clip is stood in 57 files. The owner asked for three things: every effect can be
changed, an effect comes when a good editor would use it, and it says why.

## Decision

1. **An effect is a class.** `ClipEffect<PARAMS>` has a name, controls (`params`), a condition (`when`), limits
   (`perClip`, `apartSec`, `notWith`) and one method, `build(moment, values, scene)`. The base class does the rest: it
   finds the moments, scores and limits them, writes the reason, keeps the identity of a proposal and says why nothing
   came. The plain form is gone, so there is no branch on the kind of an effect.
2. **A condition is an object made of small parts.** `all(reaction(), layout("stack", "head"), inside(0.4))`. Each part
   can find moments, check a moment, say itself in words and name its numbers. So the window shows the condition in
   words, a person moves each number, and `explain` answers "the strongest laugh has 40% and it needs 45%".
3. **A control is data.** An `EffectParam` has a kind, a label in plain words, a lowest, a highest and a usual value. The
   window draws it, the service checks it, and the effect reads it with its type. `null` means that the effect decides,
   and the proposal says what it decided.
4. **A person's change belongs to a moment and not to a proposal.** It is saved with the effect and the second. It is
   there after a new scan, a new list, another layout and an undo. A value goes over the taste of the streamer, that over
   the taste of the owner, and that over what the effect decides.
5. **Careful, normal and wild are data in one file** (`modes.ts`): how strong a signal must be, how certain, how many
   must agree, how many effects a clip carries and how far apart.
6. **The director judges the whole clip** with a list of rules (`director-rules.ts`): a start, words that lead to the best
   moment, the moment, the reaction and the end. Each rule has its reason beside it. What a person asked for goes before
   the rules.
7. **Taking an effect out leaves nothing.** An accepted proposal remembers the things that it made and the values that it
   changed. What plays (cuts, freezes, replays) has steps of its own, because none of them leaves a thing with a name.

One test moves every control of every effect to its ends, applies the result in the editor, takes it out again and
compares. A control that changes nothing fails it. An effect without a made-up clip fails it too.

## Considered

- **Keep the plain objects and add `params` to them.** Rejected: the thresholds stay inside a function, so nobody can
  move them, and the reason why nothing came cannot be told.
- **Conditions as text or JSON.** Rejected: a language of our own needs a parser and an editor with checks, and an
  effect needs the data that its condition found (the word, the message, the line). The builder functions give both, with
  types.
- **Conditions as plain functions.** Rejected: a function can answer yes or no, and it cannot say its numbers.
- **One change of a person for each proposal id.** Rejected: the id holds the second, and a new scan moves it by a frame.

## Cost

A new effect needs a condition, controls and a made-up clip in `test-cases.ts`, so it takes longer to write. The whole
list is worked out anew for each change; on a clip of 30 seconds that takes 30 to 80 ms.

## Not covered

The numbers of the three modes are first guesses from a research note and from the owner's word that normal must feel
calm. Nobody has measured them on many Czech streams.
