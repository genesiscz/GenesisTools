---
status: Accepted
date: 2026-12-28 19:06
---

# A compilation is a plan, rendered parts and a joined movie under a normal edit

A person makes a full video from many clips. Each clip is an edit of its own over its own movie, with cuts, captions and
effects, and it changes after it was put into a video. The recording editor knows one source movie for each edit, and so does
everything that reads an edit: the renderer, the preview, the check, the words, the undo.

## Decision

1. **The plan says what the person wants** (`src/clips/lib/compilation/types.ts`): the shape, the clips in their order with
   trims, the note and the transition of each, the cards, the music. It has its own undo.
2. **Each clip is rendered once, alone** (`parts.ts`, `render-part.ts`), at one loudness. The key of a part is a hash of
   everything that is seen and heard in it, so a clip that did not change is never rendered again.
3. **The parts are joined without a new encode of the picture** (`join.ts`). The sound is joined sample by sample, each part
   exactly as long as its picture and with 8 ms of fade at both ends, and encoded once.
4. **One normal edit lies over the joined movie** (`plan-top.ts`): a piece, a note and a chapter mark for each clip, a transition
   at each join, the cards and the music. The result is a clip like every other one, so the editor, the check, the export and a
   post need nothing new.
5. **The plan and a person share that edit by a rule that code can check** (`top-items.ts`). The plan remembers a hash of each
   element it wrote. An element that is not like that any more, or that is gone, is the person's: the plan leaves it and names
   it, and "Reset" gives it back. Whatever he adds is his. A look in the edit that the library changed since stays as it is.
6. **His work belongs to a picture of a clip** (`top-moves.ts`). With a new order it goes with its clip. When the clip was
   trimmed or cut in another way it stays on the same picture, because each part says which seconds of the clip it plays. What
   would be lost is named, and the build asks before it renders anything.
7. **There is one such edit.** It lies beside the draft. The full movie gets a copy at each build and is never read back.

8. **The intro and the end are parts too** (2026-12-28 20:04, `cards.ts`). The service draws them as a short movie, and it goes through
   the same renderer. The cards of the editor play only in the export and have one plain look, so the plan writes none of them.
9. **The words of the clips get one caption style** (2026-12-28 20:04, `captions.ts`), planned on the clip's own words at every
   build. Nothing of it is written into the clip.

## Considered

- **Many sources in one edit.** Rejected: `project.ts`, the renderer and every reader of `source` change, and the nested edits
  of the clips would have to be flattened into one list of effects.
- **One render of everything at each change.** Rejected: a changed word would cost the whole hour.
- **Ownership for each field of an element.** Rejected: a note that was moved by hand and gets other words from the plan is
  nobody's work any more, and nobody could say what "Reset" does.
- **A lock on what the plan wrote.** Rejected: the owner wants to change every part of the whole in the editor.

## Cost

The picture of a part is encoded twice, once alone and once under the edit over the whole. Parts take disk: they stay for 14
days after the last build. A build that was cut off between two files needs a note of what it was about to write
(`writing` in `compilation.json`).
