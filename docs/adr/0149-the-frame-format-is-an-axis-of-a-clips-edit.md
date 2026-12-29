---
status: Accepted
date: 2026-12-28 19:06
---

# The frame format is an axis of a clip's edit

A clip is made upright. The same clip has to stand in a wide or a square video, with the same words and the same cuts, and a
person wants to place things in each shape.

## Decision

1. **One clip has one set of words, facts and cuts, and one edit for each shape.** The edit beside the movie is the clip's own
   shape. Another shape lies in `clips/<id>/faces/<format>/edit.json`.
2. **The movie's things come from the clip at every build** (`src/clips/lib/compilation/faces.ts`): the cuts and speeds, the zooms on
   the picture, marks and hidden parts, the sound, the captions with their look. They are tied to a second or a place of the
   source, which is the same in every shape.
3. **The canvas's things belong to the shape:** the frame, the layers, texts that somebody put there, zooms on the canvas. The
   first form of a new shape is the whole source, with a soft copy of it where the source leaves room, and the captions low in
   the part that no player covers.
4. **A section that a person changed in a shape follows the clip no more.** `face.json` holds a hash of each section as it was
   taken over, the same rule as in ADR 0148.

## Considered

- **A second clip for each shape.** Rejected: words and cuts drift apart with the first correction.
- **Branches by format inside one edit.** Rejected: every element, every operation and both renderers would need them.

## Cost

A shape is worked out anew at each build. Which section is the source's and which one is the canvas's is a rule that a new
kind of element has to answer. The upright layouts and effects do not come along; the director works on the clip's own shape only
until it learns the others.
