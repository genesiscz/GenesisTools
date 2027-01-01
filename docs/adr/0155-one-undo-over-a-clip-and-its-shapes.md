---
status: Accepted
date: 2026-12-28 23:45
---

# One Undo over a clip and its shapes

ADR 0153 gave a shape of a clip a list and steps of its own, but only the tools of the video page used them. A clip that was opened
from a full video was edited upright, and the wide picture that a person had just seen was nowhere in the editor.

## Decision

1. **Every tool of the editor names the shape** (`format` beside `clipId`, `src/clips/lib/service/shape-doors.ts`). The service
   puts the change into the edit and the list of that shape, and the upright clip stays as it is. The window adds the name in one
   place (`ShapedBackend`), so no page has to know of shapes.
2. **Cuts, words and hidden sounds are one set for every shape.** A change of them that is made in a shape goes into the clip, and the
   pages Cut, Transitions and Words say so.
3. **Undo goes over the edit, as it does in the upright clip.** A step of a shape holds the edit, the list and the record of the
   shape; a step that also changed the clip holds the clip before and after, and takes both back. A change that the recorder's
   tools made is a step too, because the window tells its name afterwards (`clip.settle`).
4. **An effect follows the clip until a person decides about it in the shape.** The record of the shape (`face.json`) keeps which
   choice of the clip it followed, so a new choice there still arrives, and "not here" stays "not here".
5. **The director keeps off a canvas that a person changed on the picture, and only off that.** Layout, captions and effects still
   change what is their own there. This replaces points 3 and 4 of ADR 0153.
6. **A change that meets something made by hand asks.** Every method refuses with one code, and takes `replace` as the yes.

## Considered

- **An Undo of the clip and one of each shape, side by side.** Rejected: a cut in the wide editor would be a step that ⌘Z there does
  not know, and a person does not know which file his last change went into.
- **The shape as a copy of the clip that is merged back.** Rejected: two people of one mind, the person in the wide and in the upright
  picture, would overwrite each other's captions.
- **A change in a shape writes the upright clip too.** Rejected by the owner's order: the clip that was posted must not change because
  a video needed another layout.

## Cost

A change in a shape reads and writes up to five small files under one lock of the clip. A change in the clip works out the shapes
again when they are opened or built, not at once. A step that is older than a change made in the upright clip keeps the cuts of
that clip, and says so.
