---
status: Accepted
date: 2026-12-28 23:57
---

# A level for the viewers is worked out from single words, and a hand is saved

Source: Package P24 of `2026-12-28-FullVideoAndPowerEditor.md`

## Context

The tool put tones over the strong words of a clip as one effect. Nobody could see which words it had found, no single word
could be heard again, and "for children" or "for every app" was no choice at all. The owner asked for the words on the
timeline, each to be switched, and for one setting that says who may watch.

## Decision

- Each rude word is its own proposal of the effect `bleep`. An old proposal over many words is split when it is read.
- The level (`look.audience`) is a big switch like the others. What it hides is worked out from the words each time
  (`lib/audience/levels.ts`), and nothing about a word is saved because of a level.
- What a person turned over is saved apart (`audience.hand` in the list of the clip) and is asked before the level.
- A version for a stricter account, and a video of many clips on one level, are worked out from the clip in the same way
  (`at-level.ts`). The clip on the disk does not change. The key of a version is made of everything that is seen and heard
  in it, so it is drawn once.
- A change of the list of words or of a level changes no clip that is made. The clip says what would change.

## Considered

- One proposal with a list of switched-off words. The timeline, the undo and the values of one word would each need a
  second way beside the one that every effect has.
- A copy of the clip for each account. Two copies drift apart with the first correction of a word.
- A level that turns the words over once and is forgotten. Then a later level cannot know which words a person chose.

## Consequences

- A word that is corrected, or a new list, is judged again by the level, and the hand of a person stays.
- The start of a clip counts in what plays, so a cut can bring a word into the first seconds. The page says so, and
  nothing changes by itself.
- Two exports lie beside each other: `exports/` has the movie of the clip, `exports/<level>/` the versions.
- Text that is part of the stream's own picture is not read.
