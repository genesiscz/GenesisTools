---
status: Accepted (points 3 and 4 replaced by ADR 0155)
date: 2026-12-28 20:39
---

# The director works out each shape of a clip anew

ADR 0149 gave a clip one edit for each shape, and left the canvas of a new shape empty: the whole picture of the stream. In a
wide video that is the raw stream, with a small face, the names of donors and a menu that fills the picture.

## Decision

1. **A layout and an effect say for which shapes they are made** (`formats` in `src/clips/lib/scenes/layouts.ts` and
   `src/clips/lib/clip-effect.ts`). An upright layout never stands in a wide picture. Every other effect works in all of them and
   takes its place from the free part of the shape.
2. **The canvas of a shape is worked out from its list at every build** (`src/clips/lib/compilation/direct.ts`), and never copied
   from the clip: the layout of the shape, and each effect that is in the clip, at the same moment. So a new cut in the clip
   changes the layout too.
3. **What a person chooses in a shape is a list of its own**, beside the edit of the shape: `edit.json.proposals.json` and
   `edit.json.steps.json`. The path of that edit names the shape everywhere a movie names a clip, so every tool for a clip works
   there. Undo goes over the list, because the edit follows from it.
4. **What he changes on the picture in the editor is his**, and from then on the director keeps off this canvas (ADR 0149).
5. **A wide plan asks for each sentence what is worth looking at**, holds a layout for four seconds, and checks the result as an
   editor would (`src/clips/lib/scenes/wide-faults.ts`): a cut face, a second face, half a board or half a text sends it back to a
   plainer layout, down to the stream as it is.

## Considered

- **One planner with branches by shape.** Rejected: an upright picture has to cut the stream, and a wide one can always show all of
  it. The questions differ, and only the scenes, the parts and the arrangement are shared.
- **Layouts of a wide picture as proposals that a person takes.** Rejected: a video of many clips would start as the raw stream
  again, and every clip would need a hand.
- **The upright choices moved to the wide picture.** Rejected for boxes of the game and places on the canvas, because they were made
  for a narrow picture. Where his camera stands holds in every shape, and "only the face here" is taken as a wish.

## Cost

A build plans each clip again (15 to 270 ms on fourteen real clips); a memory by the files of the clip saves the pages from it. A
shape without layouts of its own (the square) still shows the whole picture.
